import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash } from 'node:crypto';
import type { Connection } from '@salesforce/core';
import * as xml2js from 'xml2js';
import { isExcluded } from './exclude.js';

/** Custom metadata type that holds one access log config per record page. */
export const PAGE_TYPE = 'rflib_Access_Log_Page';
/** Custom metadata type that holds the related records logged with a page view. */
export const RELATED_TYPE = 'rflib_Access_Log_Related';
/** Name of the RFLIB-GOV component that logs record page views. */
export const CONTAINER_COMPONENT = 'rflibAccessLogContainer';

const FLEXIPAGE_SUFFIX = '.flexipage-meta.xml';
const CMDT_SUFFIX = '.md-meta.xml';
const DEVELOPER_NAME_MAX = 40;
const LABEL_MAX = 40;

const SINGLE_RELATED_LIST = 'force:relatedListSingleContainer';
const DYNAMIC_RELATED_LIST = 'lst:dynamicRelatedList';
const RELATED_RECORD_COMPONENTS: ReadonlySet<string> = new Set(['force:relatedRecord', 'console:relatedRecord']);
const LAYOUT_RELATED_LISTS = 'force:relatedListContainer';

/** Date literals of list view filters, which the access log conditions cannot bind. */
const DATE_LITERAL = /^(?:TODAY|YESTERDAY|TOMORROW|(?:LAST|THIS|NEXT)_[A-Z_]+|(?:LAST|NEXT|N)_[A-Z_]*:\d+)$/i;

/** Maps a dynamic related list filter operator to the access log condition operator. */
const FILTER_OPERATORS: Readonly<Record<string, { single: string; list?: string }>> = {
  EQUALS: { single: 'equals', list: 'in' },
  NOT_EQUALS: { single: 'notEquals', list: 'notIn' },
  NOT_EQUAL: { single: 'notEquals', list: 'notIn' },
  GREATER_THAN: { single: 'greaterThan' },
  LESS_THAN: { single: 'lessThan' },
  GREATER_OR_EQUAL: { single: 'greaterOrEqual' },
  GREATER_THAN_OR_EQUAL: { single: 'greaterOrEqual' },
  LESS_OR_EQUAL: { single: 'lessOrEqual' },
  LESS_THAN_OR_EQUAL: { single: 'lessOrEqual' },
  CONTAINS: { single: 'contains', list: 'in' },
  STARTS_WITH: { single: 'startsWith' },
};

export type AccessLogCondition = {
  id: number;
  field: string;
  operator: string;
  value?: string | string[];
};

export type AccessLogConditions = {
  conditions?: AccessLogCondition[];
  logic?: string;
  orderBy?: Array<{ field: string; direction: 'ASC' | 'DESC' }>;
  limit?: number;
};

/** A component found on a FlexiPage, with its properties flattened. */
export type FlexiPageComponent = {
  name: string;
  identifier?: string;
  properties: Map<string, string>;
  listProperties: Map<string, string[]>;
  hasVisibilityRule: boolean;
};

export type ParsedFlexiPage = {
  name: string;
  filePath: string;
  type?: string;
  sobjectType?: string;
  masterLabel?: string;
  components: FlexiPageComponent[];
  /** Field items of field sections (Dynamic Forms), such as Record.AccountId */
  fieldItems: string[];
};

export type CmdtValue = { field: string; type?: string; value?: string };

/** A custom metadata record as stored in a .md-meta.xml file. */
export type CmdtRecord = {
  type: string;
  developerName: string;
  label: string;
  protected: boolean;
  values: CmdtValue[];
  filePath?: string;
};

export type DesiredRelated = {
  sourceKey: string;
  developerName: string;
  label: string;
  relationType: 'Child' | 'Parent';
  objectApiName: string;
  lookupField: string;
  conditions?: string;
  sortOrder: number;
  detail: string;
};

export type DesiredPage = {
  flexiPage: string;
  configName: string;
  label: string;
  objectApiName: string;
  related: DesiredRelated[];
  unresolved: string[];
  notes: string[];
};

export type SyncActionType = 'NEW' | 'CHANGED' | 'UNCHANGED' | 'DELETE' | 'SKIPPED';

export type SyncAction = {
  action: SyncActionType;
  type: string;
  developerName: string;
  detail: string;
  filePath: string;
  /** File content to write; absent for unchanged, skipped and deleted records */
  content?: string;
};

export type PageSyncResult = {
  flexiPage: string;
  configName?: string;
  actions: SyncAction[];
  unresolved: string[];
  notes: string[];
};

export type AccessLogSyncSummary = {
  new: number;
  changed: number;
  unchanged: number;
  deleted: number;
  skipped: number;
};

export type AccessLogSyncResult = {
  pages: PageSyncResult[];
  summary: AccessLogSyncSummary;
  written: boolean;
};

export type AccessLogSyncOptions = {
  sourcepath: string;
  pages?: string[];
  exclude?: string;
  includeFieldLookups?: boolean;
  connection?: Connection;
};

type XmlElement = Record<string, unknown>;
type SourceField = { objectApiName: string; fieldApiName: string; referenceTo: string[]; relationshipName?: string };
type ChildRelationship = { childObject: string; field: string };

const parser = new xml2js.Parser({ explicitArray: true, xmlns: false });

const asElements = (value: unknown): XmlElement[] =>
  Array.isArray(value) ? value.filter((v): v is XmlElement => typeof v === 'object' && v !== null) : [];

const textOf = (value: unknown): string | undefined => {
  const first: unknown = Array.isArray(value) ? value[0] : value;
  if (typeof first === 'string') return first;
  if (typeof first === 'object' && first !== null) {
    const inner = (first as XmlElement)['_'];
    return typeof inner === 'string' ? inner : undefined;
  }
  return undefined;
};

const childText = (element: XmlElement, key: string): string | undefined => textOf(element[key]);

const escapeXml = (value: string): string => value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');

/** Recursively lists files below a directory that end with the given suffix. */
export async function findFiles(dirPath: string, suffix: string, exclude?: string): Promise<string[]> {
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(dirPath, { withFileTypes: true });
  } catch {
    return [];
  }
  const nested = await Promise.all(
    entries.map(async (entry) => {
      const filePath = path.join(dirPath, entry.name);
      if (entry.name === 'node_modules' || entry.name.startsWith('.') || isExcluded(filePath, exclude)) {
        return [];
      }
      if (entry.isDirectory()) return findFiles(filePath, suffix, exclude);
      return entry.name.endsWith(suffix) ? [filePath] : [];
    })
  );
  return nested.flat().sort();
}

/** Parses a FlexiPage, collecting every component and field item in all of its regions and facets. */
export async function parseFlexiPage(content: string, filePath: string): Promise<ParsedFlexiPage> {
  const parsed = (await parser.parseStringPromise(content)) as XmlElement;
  const root = parsed['FlexiPage'] as XmlElement | undefined;
  if (!root) {
    throw new Error(`${filePath} is not a FlexiPage`);
  }

  const components: FlexiPageComponent[] = [];
  const fieldItems: string[] = [];
  for (const region of asElements(root['flexiPageRegions'])) {
    for (const item of asElements(region['itemInstances'])) {
      for (const instance of asElements(item['componentInstance'])) {
        components.push(toComponent(instance));
      }
      for (const field of asElements(item['fieldInstance'])) {
        const fieldItem = childText(field, 'fieldItem');
        if (fieldItem) fieldItems.push(fieldItem);
      }
    }
  }

  return {
    name: path.basename(filePath).slice(0, -FLEXIPAGE_SUFFIX.length),
    filePath,
    type: childText(root, 'type'),
    sobjectType: childText(root, 'sobjectType'),
    masterLabel: childText(root, 'masterLabel'),
    components,
    fieldItems,
  };
}

function toComponent(instance: XmlElement): FlexiPageComponent {
  const properties = new Map<string, string>();
  const listProperties = new Map<string, string[]>();
  for (const property of asElements(instance['componentInstanceProperties'])) {
    const name = childText(property, 'name');
    if (!name) continue;
    const value = childText(property, 'value');
    if (value !== undefined) properties.set(name, value);
    const items = asElements(property['valueList']).flatMap((list) => asElements(list['valueListItems']));
    if (items.length > 0) {
      listProperties.set(
        name,
        items.map((entry) => childText(entry, 'value')).filter((v): v is string => v !== undefined)
      );
    }
  }
  return {
    name: childText(instance, 'componentName') ?? '',
    identifier: childText(instance, 'identifier'),
    properties,
    listProperties,
    hasVisibilityRule: asElements(instance['visibilityRule']).length > 0,
  };
}

/** Parses a custom metadata record file. */
export async function parseCmdtRecord(content: string, filePath: string): Promise<CmdtRecord> {
  const parsed = (await parser.parseStringPromise(content)) as XmlElement;
  const root = parsed['CustomMetadata'] as XmlElement | undefined;
  if (!root) {
    throw new Error(`${filePath} is not a custom metadata record`);
  }
  const fileName = path.basename(filePath).slice(0, -CMDT_SUFFIX.length);
  const dot = fileName.indexOf('.');
  const values: CmdtValue[] = asElements(root['values']).map((entry) => {
    const valueElement = asElements(entry['value'])[0];
    const attributes = valueElement?.['$'] as Record<string, string> | undefined;
    const isNil = attributes?.['xsi:nil'] === 'true';
    return {
      field: childText(entry, 'field') ?? '',
      type: attributes?.['xsi:type'],
      value: isNil ? undefined : (textOf(entry['value']) ?? ''),
    };
  });
  return {
    type: fileName.slice(0, dot),
    developerName: fileName.slice(dot + 1),
    label: childText(root, 'label') ?? fileName.slice(dot + 1),
    protected: childText(root, 'protected') === 'true',
    values,
    filePath,
  };
}

/** Renders a custom metadata record the way Salesforce retrieves it. */
export function renderCmdtRecord(record: CmdtRecord): string {
  const lines = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<CustomMetadata xmlns="http://soap.sforce.com/2006/04/metadata" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xmlns:xsd="http://www.w3.org/2001/XMLSchema">',
    `    <label>${escapeXml(record.label)}</label>`,
    `    <protected>${record.protected ? 'true' : 'false'}</protected>`,
  ];
  for (const entry of record.values) {
    lines.push('    <values>', `        <field>${escapeXml(entry.field)}</field>`);
    if (entry.value === undefined) {
      lines.push('        <value xsi:nil="true"/>');
    } else {
      lines.push(`        <value xsi:type="${entry.type ?? 'xsd:string'}">${escapeXml(entry.value)}</value>`);
    }
    lines.push('    </values>');
  }
  lines.push('</CustomMetadata>', '');
  return lines.join('\n');
}

const getValue = (record: CmdtRecord, field: string): string | undefined =>
  record.values.find((entry) => entry.field === field)?.value;

const setValue = (record: CmdtRecord, field: string, type: string, value: string | undefined): void => {
  const existing = record.values.find((entry) => entry.field === field);
  if (existing) {
    existing.value = value;
    existing.type = value === undefined ? existing.type : type;
  } else {
    record.values.push({ field, type, value });
  }
};

/** Turns any text into a valid custom metadata developer name. */
export function toDeveloperName(raw: string): string {
  let name = raw
    .replace(/__[a-z]$/i, '')
    .replace(/[^A-Za-z0-9_]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!/^[A-Za-z]/.test(name)) name = `X_${name}`;
  if (name.length > DEVELOPER_NAME_MAX) {
    const hash = createHash('sha1').update(raw).digest('hex').slice(0, 6);
    name = `${name.slice(0, DEVELOPER_NAME_MAX - hash.length - 1).replace(/_+$/, '')}_${hash}`;
  }
  return name;
}

const toLabel = (developerName: string): string => developerName.replace(/_/g, ' ').slice(0, LABEL_MAX).trim();

/** Normalizes a field reference such as Contact.AccountId or {!Record.AccountId} to the field name. */
const stripFieldPrefix = (value: string): string => {
  const trimmed = value.replace(/^\{!/, '').replace(/\}$/, '').trim();
  const dot = trimmed.lastIndexOf('.');
  return dot >= 0 ? trimmed.slice(dot + 1) : trimmed;
};

/**
 * Converts the filters of a dynamic related list, such as Status|EQUALS|["Open","Escalated"],
 * into access log conditions. Returns a reason instead when a filter cannot be converted.
 */
export function convertAdminFilters(filters: string[]): { conditions: AccessLogCondition[] } | { reason: string } {
  const conditions: AccessLogCondition[] = [];
  for (const filter of filters) {
    const [field, rawOperator, ...rest] = filter.split('|');
    const rawValue = rest.join('|');
    const mapping = FILTER_OPERATORS[(rawOperator ?? '').toUpperCase()];
    if (!field || !mapping) {
      return { reason: `filter "${filter}" uses an operator the access log does not support` };
    }

    let values: string[] | undefined;
    if (rawValue.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(rawValue);
        values = Array.isArray(parsed) ? parsed.map((v) => String(v)) : undefined;
      } catch {
        values = undefined;
      }
    }

    const checkLiteral = (value: string): boolean => DATE_LITERAL.test(value);
    if ((values ?? [rawValue]).some(checkLiteral)) {
      return { reason: `filter "${filter}" uses a relative date, which the access log cannot bind` };
    }

    const id = conditions.length + 1;
    const fieldName = stripFieldPrefix(field);
    if (values && values.length !== 1) {
      if (!mapping.list) {
        return { reason: `filter "${filter}" compares a list with an operator that takes one value` };
      }
      conditions.push({ id, field: fieldName, operator: mapping.list, value: values });
    } else {
      conditions.push({ id, field: fieldName, operator: mapping.single, value: values ? values[0] : rawValue });
    }
  }
  return { conditions };
}

/** Reads the object and field metadata in the project, so relationships resolve without an org. */
export async function loadSourceFields(sourcepath: string): Promise<SourceField[]> {
  const files = await findFiles(sourcepath, '.field-meta.xml');
  const fields = await Promise.all(
    files.map(async (filePath): Promise<SourceField | undefined> => {
      const fieldsDir = path.dirname(filePath);
      if (path.basename(fieldsDir) !== 'fields') return undefined;
      const objectApiName = path.basename(path.dirname(fieldsDir));
      const content = await fs.promises.readFile(filePath, 'utf8');
      const parsed = (await parser.parseStringPromise(content)) as XmlElement;
      const root = parsed['CustomField'] as XmlElement | undefined;
      if (!root) return undefined;
      const referenceTo = (Array.isArray(root['referenceTo']) ? (root['referenceTo'] as unknown[]) : [])
        .map((v) => textOf([v]))
        .filter((v): v is string => v !== undefined);
      return {
        objectApiName,
        fieldApiName: path.basename(filePath).slice(0, -'.field-meta.xml'.length),
        referenceTo,
        relationshipName: childText(root, 'relationshipName'),
      };
    })
  );
  return fields.filter((field): field is SourceField => field !== undefined);
}

type DescribeResult = {
  fields?: Array<{ name: string; type?: string; referenceTo?: string[] }>;
  childRelationships?: Array<{ childSObject: string; field: string; relationshipName?: string | null }>;
};

/** Resolves relationships from source first and asks the org's describe only for the rest. */
export class SchemaResolver {
  private readonly describes = new Map<string, Promise<DescribeResult | undefined>>();

  public constructor(
    private readonly sourceFields: SourceField[],
    private readonly connection?: Connection
  ) {}

  public get canDescribe(): boolean {
    return this.connection !== undefined;
  }

  public async childRelationship(
    parentObject: string,
    relationshipName: string
  ): Promise<ChildRelationship | undefined> {
    const fromSource = this.sourceFields.find(
      (field) =>
        field.relationshipName !== undefined &&
        `${field.relationshipName}__r`.toLowerCase() === relationshipName.toLowerCase() &&
        field.referenceTo.some((target) => target.toLowerCase() === parentObject.toLowerCase())
    );
    if (fromSource) return { childObject: fromSource.objectApiName, field: fromSource.fieldApiName };

    const describe = await this.describe(parentObject);
    const relationship = describe?.childRelationships?.find(
      (entry) => entry.relationshipName?.toLowerCase() === relationshipName.toLowerCase()
    );
    return relationship ? { childObject: relationship.childSObject, field: relationship.field } : undefined;
  }

  /** Returns the object a lookup field points to, or undefined when the field is not a lookup. */
  public async lookupTarget(objectApiName: string, fieldApiName: string): Promise<string | undefined> {
    const fromSource = this.sourceFields.find(
      (field) =>
        field.objectApiName.toLowerCase() === objectApiName.toLowerCase() &&
        field.fieldApiName.toLowerCase() === fieldApiName.toLowerCase()
    );
    if (fromSource) return fromSource.referenceTo.length === 1 ? fromSource.referenceTo[0] : undefined;

    const describe = await this.describe(objectApiName);
    const field = describe?.fields?.find((entry) => entry.name.toLowerCase() === fieldApiName.toLowerCase());
    return field?.type === 'reference' && field.referenceTo?.length === 1 ? field.referenceTo[0] : undefined;
  }

  private describe(objectApiName: string): Promise<DescribeResult | undefined> {
    if (!this.connection) return Promise.resolve(undefined);
    const key = objectApiName.toLowerCase();
    let pending = this.describes.get(key);
    if (!pending) {
      const connection = this.connection;
      pending = (async (): Promise<DescribeResult | undefined> => {
        try {
          return (await connection.sobject(objectApiName).describe()) as DescribeResult;
        } catch {
          return undefined;
        }
      })();
      this.describes.set(key, pending);
    }
    return pending;
  }
}

const describeConditions = (spec: AccessLogConditions): string => {
  const parts: string[] = [];
  const count = spec.conditions?.length ?? 0;
  parts.push(count === 0 ? 'no conditions' : `${count} condition${count === 1 ? '' : 's'}`);
  if (spec.orderBy?.length) parts.push(`sorted by ${spec.orderBy.map((o) => `${o.field} ${o.direction}`).join(', ')}`);
  if (spec.limit) parts.push(`limit ${spec.limit}`);
  return parts.join(', ');
};

const parseLimit = (value: string | undefined): number | undefined => {
  const parsed = value ? Number.parseInt(value, 10) : NaN;
  return Number.isFinite(parsed) && parsed > 0 ? parsed : undefined;
};

const visibilityNote = (component: FlexiPageComponent, label: string): string | undefined => {
  if (!component.hasVisibilityRule) return undefined;
  return component.name.endsWith(CONTAINER_COMPONENT)
    ? `${label} has a visibility rule; page views are logged only when it shows`
    : `${label} has a visibility rule; its records are logged whether or not it shows`;
};

/** Turns a related list component's filters, sort and row count into access log conditions. */
function relatedListSpec(component: FlexiPageComponent): { spec: AccessLogConditions } | { reason: string } {
  if (component.name !== DYNAMIC_RELATED_LIST) {
    const rows = parseLimit(component.properties.get('rowsToDisplay'));
    return { spec: rows === undefined ? {} : { limit: rows } };
  }

  const spec: AccessLogConditions = {};
  const filters = component.listProperties.get('adminFilters') ?? [];
  if (filters.length > 0) {
    const converted = convertAdminFilters(filters);
    if ('reason' in converted) return { reason: converted.reason };
    spec.conditions = converted.conditions;
  }
  const sortField = component.properties.get('sortFieldAlias');
  if (sortField && sortField !== '__DEFAULT__') {
    const direction = component.properties.get('sortFieldOrder') === 'Descending' ? 'DESC' : 'ASC';
    spec.orderBy = [{ field: stripFieldPrefix(sortField), direction }];
  }
  const limit = parseLimit(component.properties.get('maxRecordsToDisplay'));
  if (limit !== undefined) spec.limit = limit;
  return { spec };
}

/** Collects the related entries, unresolved parts and notes of one record page. */
class DesiredPageBuilder {
  public readonly related: DesiredRelated[] = [];
  public readonly unresolved: string[] = [];
  public readonly notes: string[] = [];
  private readonly usedKeys = new Map<string, number>();
  private readonly usedNames = new Set<string>();
  private readonly page: ParsedFlexiPage;
  private readonly resolver: SchemaResolver;
  private readonly objectApiName: string;
  private readonly configName: string;

  public constructor(page: ParsedFlexiPage, resolver: SchemaResolver, objectApiName: string, configName: string) {
    this.page = page;
    this.resolver = resolver;
    this.objectApiName = objectApiName;
    this.configName = configName;
  }

  private get lookupHint(): string {
    return this.resolver.canDescribe ? ' or the org' : '; add --target-org to look it up';
  }

  /** Adds what one component on the page needs. */
  public async addComponent(component: FlexiPageComponent): Promise<void> {
    const label = component.identifier ?? component.name;
    const note = visibilityNote(component, label);
    if (note) this.notes.push(note);

    if (component.name === SINGLE_RELATED_LIST || component.name === DYNAMIC_RELATED_LIST) {
      await this.addRelatedList(component, label);
    } else if (RELATED_RECORD_COMPONENTS.has(component.name)) {
      const lookup = component.properties.get('lookupFieldName');
      if (lookup) await this.addParent(lookup, label);
    } else if (component.name === LAYOUT_RELATED_LISTS) {
      this.unresolved.push(`${label}: its related lists come from the page layout; add entries by hand`);
    } else if (!component.name.includes(':') && component.name !== CONTAINER_COMPONENT) {
      this.unresolved.push(
        `${label}: custom component ${component.name}; add entries by hand if it shows related records`
      );
    }
  }

  /** Adds a Parent entry for every lookup field shown on the page. */
  public async addFieldLookups(): Promise<void> {
    for (const fieldItem of this.page.fieldItems) {
      const fieldName = stripFieldPrefix(fieldItem);
      // eslint-disable-next-line no-await-in-loop -- fields resolve in page order
      if (fieldName && (await this.resolver.lookupTarget(this.objectApiName, fieldName))) {
        // eslint-disable-next-line no-await-in-loop -- fields resolve in page order
        await this.addParent(fieldName, 'field');
      }
    }
  }

  private async addRelatedList(component: FlexiPageComponent, label: string): Promise<void> {
    const relationshipName = component.properties.get('relatedListApiName');
    if (!relationshipName) {
      this.unresolved.push(`${label}: no related list name`);
      return;
    }
    const relationship = await this.resolver.childRelationship(this.objectApiName, relationshipName);
    if (!relationship) {
      this.unresolved.push(`${label} ${relationshipName}: relationship not found in source${this.lookupHint}`);
      return;
    }
    const result = relatedListSpec(component);
    if ('reason' in result) {
      this.unresolved.push(`${label} ${relationshipName}: ${result.reason}`);
      return;
    }

    const spec = result.spec;
    this.add(
      {
        relationType: 'Child',
        objectApiName: relationship.childObject,
        lookupField: relationship.field,
        conditions: Object.keys(spec).length > 0 ? JSON.stringify(spec) : undefined,
        detail: `${relationship.childObject} via ${relationship.field}, ${describeConditions(spec)}`,
      },
      relationshipName
    );
  }

  private async addParent(fieldReference: string, origin: string): Promise<void> {
    const fieldName = stripFieldPrefix(fieldReference);
    if (!fieldName || fieldName.toLowerCase() === 'id' || this.hasParent(fieldName)) return;
    const target = await this.resolver.lookupTarget(this.objectApiName, fieldName);
    if (!target) {
      this.unresolved.push(`${origin} ${fieldName}: not a lookup in source${this.lookupHint}`);
      return;
    }
    this.add(
      {
        relationType: 'Parent',
        objectApiName: target,
        lookupField: fieldName,
        detail: `parent ${target} via ${this.objectApiName}.${fieldName}`,
      },
      fieldName
    );
  }

  private hasParent(fieldName: string): boolean {
    return this.related.some(
      (entry) => entry.relationType === 'Parent' && entry.lookupField.toLowerCase() === fieldName.toLowerCase()
    );
  }

  private add(
    entry: Omit<DesiredRelated, 'sourceKey' | 'developerName' | 'label' | 'sortOrder'>,
    keyPart: string
  ): void {
    const baseKey = `${this.page.name}|${entry.relationType.toLowerCase()}|${keyPart}`;
    const seen = (this.usedKeys.get(baseKey) ?? 0) + 1;
    this.usedKeys.set(baseKey, seen);
    const sourceKey = seen === 1 ? baseKey : `${baseKey}#${seen}`;

    let developerName = toDeveloperName(`${this.configName}_${keyPart}${seen === 1 ? '' : `_${seen}`}`);
    for (let n = 2; this.usedNames.has(developerName.toLowerCase()); n++) {
      developerName = toDeveloperName(`${this.configName}_${keyPart}_${n}`);
    }
    this.usedNames.add(developerName.toLowerCase());
    this.related.push({
      ...entry,
      sourceKey,
      developerName,
      label: toLabel(developerName),
      sortOrder: this.related.length + 1,
    });
  }
}

/** Works out the config a record page should have, from the components on it. */
export async function buildDesiredPage(
  page: ParsedFlexiPage,
  resolver: SchemaResolver,
  options: { includeFieldLookups?: boolean } = {}
): Promise<DesiredPage> {
  const objectApiName = page.sobjectType ?? '';
  const container = page.components.find((component) => component.name.endsWith(CONTAINER_COMPONENT));
  const configName = toDeveloperName(container?.properties.get('configName') ?? page.name);
  const builder = new DesiredPageBuilder(page, resolver, objectApiName, configName);

  for (const component of page.components) {
    // eslint-disable-next-line no-await-in-loop -- components resolve in page order
    await builder.addComponent(component);
  }
  if (options.includeFieldLookups) await builder.addFieldLookups();

  return {
    flexiPage: page.name,
    configName,
    label: toLabel(container?.properties.get('configName') ?? page.masterLabel ?? page.name),
    objectApiName,
    related: builder.related,
    unresolved: builder.unresolved,
    notes: builder.notes,
  };
}

const canonicalConditions = (value: string | undefined): string | undefined => {
  if (!value?.trim()) return undefined;
  try {
    return JSON.stringify(sortKeys(JSON.parse(value)));
  } catch {
    return value.trim();
  }
};

const sortKeys = (value: unknown): unknown => {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .sort(([a], [b]) => a.localeCompare(b))
        .map(([key, entry]) => [key, sortKeys(entry)])
    );
  }
  return value;
};

const sameNumber = (a: string | undefined, b: number): boolean => a !== undefined && Number(a) === b;
const isManaged = (record: CmdtRecord): boolean => getValue(record, 'Managed_By_Sync__c') === 'true';
const sameText = (a: string | undefined, b: string | undefined): boolean =>
  (a ?? '').toLowerCase() === (b ?? '').toLowerCase();

/** Lists the fields of an existing related record that differ from what the page needs. */
function relatedDifferences(record: CmdtRecord, desired: DesiredRelated, configName: string): string[] {
  const differences: string[] = [];
  if (getValue(record, 'Access_Log_Page__c') !== configName) differences.push('Access_Log_Page__c');
  if (getValue(record, 'Relation_Type__c') !== desired.relationType) differences.push('Relation_Type__c');
  if (!sameText(getValue(record, 'Object_API_Name__c'), desired.objectApiName)) differences.push('Object_API_Name__c');
  if (!sameText(getValue(record, 'Lookup_Field__c'), desired.lookupField)) differences.push('Lookup_Field__c');
  if (canonicalConditions(getValue(record, 'Conditions__c')) !== canonicalConditions(desired.conditions)) {
    differences.push('Conditions__c');
  }
  if (!sameNumber(getValue(record, 'Sort_Order__c'), desired.sortOrder)) differences.push('Sort_Order__c');
  if (getValue(record, 'Source_Key__c') !== desired.sourceKey) differences.push('Source_Key__c');
  return differences;
}

function applyRelated(record: CmdtRecord, desired: DesiredRelated, configName: string): void {
  setValue(record, 'Access_Log_Page__c', 'xsd:string', configName);
  setValue(record, 'Relation_Type__c', 'xsd:string', desired.relationType);
  setValue(record, 'Object_API_Name__c', 'xsd:string', desired.objectApiName);
  setValue(record, 'Lookup_Field__c', 'xsd:string', desired.lookupField);
  setValue(record, 'Conditions__c', 'xsd:string', desired.conditions);
  setValue(record, 'Sort_Order__c', 'xsd:double', String(desired.sortOrder));
  setValue(record, 'Source_Key__c', 'xsd:string', desired.sourceKey);
  setValue(record, 'Managed_By_Sync__c', 'xsd:boolean', 'true');
}

const cloneRecord = (record: CmdtRecord): CmdtRecord => ({
  ...record,
  values: record.values.map((entry) => ({ ...entry })),
});
const cmdtPath = (dir: string, type: string, developerName: string): string =>
  path.join(dir, `${type}.${developerName}${CMDT_SUFFIX}`);

/** Plans the page record itself: new, unchanged, changed, or skipped when maintained by hand. */
function planPageRecord(
  desired: DesiredPage,
  pageRecord: CmdtRecord | undefined,
  configName: string,
  outputDir: string
): SyncAction {
  if (!pageRecord) {
    const record: CmdtRecord = {
      type: PAGE_TYPE,
      developerName: configName,
      label: desired.label,
      protected: false,
      values: [],
    };
    setValue(record, 'Object_API_Name__c', 'xsd:string', desired.objectApiName);
    setValue(record, 'Is_Active__c', 'xsd:boolean', 'true');
    setValue(record, 'Source_FlexiPage__c', 'xsd:string', desired.flexiPage);
    setValue(record, 'Managed_By_Sync__c', 'xsd:boolean', 'true');
    return {
      action: 'NEW',
      type: PAGE_TYPE,
      developerName: configName,
      detail: `config for ${desired.objectApiName} page ${desired.flexiPage}`,
      filePath: cmdtPath(outputDir, PAGE_TYPE, configName),
      content: renderCmdtRecord(record),
    };
  }
  if (!isManaged(pageRecord)) {
    return {
      action: 'SKIPPED',
      type: PAGE_TYPE,
      developerName: configName,
      detail: 'maintained by hand',
      filePath: pageRecord.filePath ?? '',
    };
  }

  const differences: string[] = [];
  if (!sameText(getValue(pageRecord, 'Object_API_Name__c'), desired.objectApiName)) {
    differences.push('Object_API_Name__c');
  }
  if (getValue(pageRecord, 'Source_FlexiPage__c') !== desired.flexiPage) differences.push('Source_FlexiPage__c');
  const filePath = pageRecord.filePath ?? cmdtPath(outputDir, PAGE_TYPE, configName);
  if (differences.length === 0) {
    return {
      action: 'UNCHANGED',
      type: PAGE_TYPE,
      developerName: configName,
      detail: `config for page ${desired.flexiPage}`,
      filePath,
    };
  }
  const record = cloneRecord(pageRecord);
  setValue(record, 'Object_API_Name__c', 'xsd:string', desired.objectApiName);
  setValue(record, 'Source_FlexiPage__c', 'xsd:string', desired.flexiPage);
  return {
    action: 'CHANGED',
    type: PAGE_TYPE,
    developerName: configName,
    detail: `${differences.join(', ')} changed`,
    filePath,
    content: renderCmdtRecord(record),
  };
}

/** Finds the existing record for a related entry: by source key, then by name, then by what it points to. */
function findRelatedMatch(
  candidates: CmdtRecord[],
  matched: Set<CmdtRecord>,
  entry: DesiredRelated
): CmdtRecord | undefined {
  const open = candidates.filter((record) => !matched.has(record));
  return (
    open.find((record) => getValue(record, 'Source_Key__c') === entry.sourceKey) ??
    open.find((record) => record.developerName.toLowerCase() === entry.developerName.toLowerCase()) ??
    open.find(
      (record) =>
        getValue(record, 'Relation_Type__c') === entry.relationType &&
        sameText(getValue(record, 'Lookup_Field__c'), entry.lookupField) &&
        sameText(getValue(record, 'Object_API_Name__c'), entry.objectApiName)
    )
  );
}

/** Plans one related entry against its existing record, if any. */
function planRelatedEntry(
  entry: DesiredRelated,
  match: CmdtRecord | undefined,
  configName: string,
  outputDir: string
): SyncAction {
  if (!match) {
    const record: CmdtRecord = {
      type: RELATED_TYPE,
      developerName: entry.developerName,
      label: entry.label,
      protected: false,
      values: [],
    };
    applyRelated(record, entry, configName);
    return {
      action: 'NEW',
      type: RELATED_TYPE,
      developerName: entry.developerName,
      detail: entry.detail,
      filePath: cmdtPath(outputDir, RELATED_TYPE, entry.developerName),
      content: renderCmdtRecord(record),
    };
  }

  const filePath = match.filePath ?? cmdtPath(outputDir, RELATED_TYPE, match.developerName);
  if (!isManaged(match)) {
    return {
      action: 'SKIPPED',
      type: RELATED_TYPE,
      developerName: match.developerName,
      detail: 'maintained by hand',
      filePath,
    };
  }
  const differences = relatedDifferences(match, entry, configName);
  if (differences.length === 0) {
    return {
      action: 'UNCHANGED',
      type: RELATED_TYPE,
      developerName: match.developerName,
      detail: entry.detail,
      filePath,
    };
  }
  const record = cloneRecord(match);
  applyRelated(record, entry, configName);
  return {
    action: 'CHANGED',
    type: RELATED_TYPE,
    developerName: match.developerName,
    detail: `${differences.join(', ')} changed; ${entry.detail}`,
    filePath,
    content: renderCmdtRecord(record),
  };
}

/**
 * Compares the config a page needs with the existing records, and returns the actions to take.
 * Records whose Managed_By_Sync__c is off are never changed or deleted.
 */
export function planPage(desired: DesiredPage, existing: CmdtRecord[], outputDir: string): PageSyncResult {
  const pageRecords = existing.filter((record) => record.type === PAGE_TYPE);
  const pageRecord =
    pageRecords.find((record) => record.developerName.toLowerCase() === desired.configName.toLowerCase()) ??
    pageRecords.find((record) => getValue(record, 'Source_FlexiPage__c') === desired.flexiPage);
  const configName = pageRecord?.developerName ?? desired.configName;
  const actions: SyncAction[] = [planPageRecord(desired, pageRecord, configName, outputDir)];

  const relatedRecords = existing.filter(
    (record) =>
      record.type === RELATED_TYPE &&
      (getValue(record, 'Access_Log_Page__c') ?? '').toLowerCase() === configName.toLowerCase()
  );
  const matched = new Set<CmdtRecord>();
  for (const entry of desired.related) {
    const match = findRelatedMatch(relatedRecords, matched, entry);
    if (match) matched.add(match);
    actions.push(planRelatedEntry(entry, match, configName, outputDir));
  }

  for (const record of relatedRecords) {
    if (matched.has(record) || !isManaged(record)) continue;
    actions.push({
      action: 'DELETE',
      type: RELATED_TYPE,
      developerName: record.developerName,
      detail: 'no longer on the page',
      filePath: record.filePath ?? cmdtPath(outputDir, RELATED_TYPE, record.developerName),
    });
  }

  return { flexiPage: desired.flexiPage, configName, actions, unresolved: desired.unresolved, notes: desired.notes };
}

/** Plans the deletion of the sync-managed config of a FlexiPage that no longer exists. */
export function planDeletedPage(flexiPage: string, existing: CmdtRecord[]): PageSyncResult {
  const actions: SyncAction[] = [];
  const notes: string[] = [];
  const pageRecords = existing.filter(
    (record) => record.type === PAGE_TYPE && getValue(record, 'Source_FlexiPage__c') === flexiPage
  );
  for (const pageRecord of pageRecords) {
    const related = existing.filter(
      (record) =>
        record.type === RELATED_TYPE &&
        (getValue(record, 'Access_Log_Page__c') ?? '').toLowerCase() === pageRecord.developerName.toLowerCase()
    );
    for (const record of related) {
      if (isManaged(record)) {
        actions.push({
          action: 'DELETE',
          type: RELATED_TYPE,
          developerName: record.developerName,
          detail: 'page was deleted',
          filePath: record.filePath ?? '',
        });
      } else {
        actions.push({
          action: 'SKIPPED',
          type: RELATED_TYPE,
          developerName: record.developerName,
          detail: 'maintained by hand',
          filePath: record.filePath ?? '',
        });
      }
    }
    if (isManaged(pageRecord) && related.every(isManaged)) {
      actions.push({
        action: 'DELETE',
        type: PAGE_TYPE,
        developerName: pageRecord.developerName,
        detail: 'page was deleted',
        filePath: pageRecord.filePath ?? '',
      });
    } else {
      actions.push({
        action: 'SKIPPED',
        type: PAGE_TYPE,
        developerName: pageRecord.developerName,
        detail: 'kept, because it is or has records maintained by hand',
        filePath: pageRecord.filePath ?? '',
      });
      notes.push(`page record ${pageRecord.developerName} was kept; remove it by hand if it is no longer needed`);
    }
  }
  return { flexiPage, configName: pageRecords[0]?.developerName, actions, unresolved: [], notes };
}

/** Reads all access log config records below the source path. */
export async function loadExistingRecords(sourcepath: string): Promise<CmdtRecord[]> {
  const files = (await findFiles(sourcepath, CMDT_SUFFIX)).filter((filePath) => {
    const fileName = path.basename(filePath);
    return fileName.startsWith(`${PAGE_TYPE}.`) || fileName.startsWith(`${RELATED_TYPE}.`);
  });
  return Promise.all(
    files.map(async (filePath) => parseCmdtRecord(await fs.promises.readFile(filePath, 'utf8'), filePath))
  );
}

/** Picks the folder for new records: the folder that already holds access log records, else one beside the page's flexipages folder. */
export function outputDirFor(flexiPagePath: string, existing: CmdtRecord[]): string {
  const known = existing.find((record) => record.filePath)?.filePath;
  if (known) return path.dirname(known);
  return path.join(path.dirname(path.dirname(flexiPagePath)), 'customMetadata');
}

const summarize = (pages: PageSyncResult[]): AccessLogSyncSummary => {
  const summary: AccessLogSyncSummary = { new: 0, changed: 0, unchanged: 0, deleted: 0, skipped: 0 };
  for (const action of pages.flatMap((page) => page.actions)) {
    if (action.action === 'NEW') summary.new++;
    else if (action.action === 'CHANGED') summary.changed++;
    else if (action.action === 'UNCHANGED') summary.unchanged++;
    else if (action.action === 'DELETE') summary.deleted++;
    else summary.skipped++;
  }
  return summary;
};

const flexiPageNameOf = (filePath: string): string => path.basename(filePath).replace(FLEXIPAGE_SUFFIX, '');

/**
 * Works out every change the sync would make, without writing anything.
 * Pages are in scope when they hold the access log component; with --pages only the listed ones are.
 */
export async function planAccessLogSync(options: AccessLogSyncOptions): Promise<AccessLogSyncResult> {
  const existing = await loadExistingRecords(options.sourcepath);
  const resolver = new SchemaResolver(await loadSourceFields(options.sourcepath), options.connection);

  let pageFiles: string[];
  const deletedPages: string[] = [];
  if (options.pages && options.pages.length > 0) {
    pageFiles = [];
    for (const listed of options.pages) {
      if (fs.existsSync(listed)) {
        pageFiles.push(listed);
      } else {
        deletedPages.push(flexiPageNameOf(listed));
      }
    }
  } else {
    pageFiles = await findFiles(options.sourcepath, FLEXIPAGE_SUFFIX, options.exclude);
  }

  const results: PageSyncResult[] = [];
  for (const filePath of pageFiles) {
    if (isExcluded(filePath, options.exclude)) continue;
    // eslint-disable-next-line no-await-in-loop -- pages share the describe cache and the output order
    const page = await parseFlexiPage(await fs.promises.readFile(filePath, 'utf8'), filePath);
    const hasContainer = page.components.some((component) => component.name.endsWith(CONTAINER_COMPONENT));
    if (!hasContainer) {
      const configured = existing.some(
        (record) => record.type === PAGE_TYPE && getValue(record, 'Source_FlexiPage__c') === page.name
      );
      if (configured) {
        results.push({
          flexiPage: page.name,
          actions: [],
          unresolved: [],
          notes: ['the page has access log config but no access log component; add the component or remove the config'],
        });
      }
      continue;
    }
    if (page.type && page.type !== 'RecordPage') {
      results.push({
        flexiPage: page.name,
        actions: [],
        unresolved: [`page type ${page.type} is not a record page`],
        notes: [],
      });
      continue;
    }
    // eslint-disable-next-line no-await-in-loop -- see above
    const desired = await buildDesiredPage(page, resolver, { includeFieldLookups: options.includeFieldLookups });
    results.push(planPage(desired, existing, outputDirFor(filePath, existing)));
  }

  for (const flexiPage of deletedPages) {
    results.push(planDeletedPage(flexiPage, existing));
  }

  return { pages: results, summary: summarize(results), written: false };
}

/** Writes and deletes the files a plan lists. */
export async function applyAccessLogSync(result: AccessLogSyncResult): Promise<void> {
  for (const action of result.pages.flatMap((page) => page.actions)) {
    if ((action.action === 'NEW' || action.action === 'CHANGED') && action.content) {
      // eslint-disable-next-line no-await-in-loop -- writes stay in order
      await fs.promises.mkdir(path.dirname(action.filePath), { recursive: true });
      // eslint-disable-next-line no-await-in-loop -- writes stay in order
      await fs.promises.writeFile(action.filePath, action.content, 'utf8');
    } else if (action.action === 'DELETE' && action.filePath) {
      // eslint-disable-next-line no-await-in-loop -- deletes stay in order
      await fs.promises.rm(action.filePath, { force: true });
    }
  }
  result.written = true;
}

/** True when the plan would change any file. */
export const hasChanges = (result: AccessLogSyncResult): boolean =>
  result.summary.new + result.summary.changed + result.summary.deleted > 0;
