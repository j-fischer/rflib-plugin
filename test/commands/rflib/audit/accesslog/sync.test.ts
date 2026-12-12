/* eslint-disable camelcase -- Salesforce API names */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { TestContext } from '@salesforce/core/testSetup';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import type { Connection } from '@salesforce/core';
import RflibAuditAccesslogSync from '../../../../../src/commands/rflib/audit/accesslog/sync.js';
import {
  applyAccessLogSync,
  buildDesiredPage,
  convertAdminFilters,
  parseCmdtRecord,
  parseFlexiPage,
  planAccessLogSync,
  renderCmdtRecord,
  SchemaResolver,
  toDeveloperName,
} from '../../../../../src/shared/accessLogSync.js';
import { buildMockConnection } from '../../../../helpers/mockConnection.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SAMPLE_DIR = path.join(__dirname, 'sample');

const DESCRIBES: Record<string, unknown> = {
  Account: {
    fields: [{ name: 'ParentId', type: 'reference', referenceTo: ['Account'] }],
    childRelationships: [{ childSObject: 'Contact', field: 'AccountId', relationshipName: 'Contacts' }],
  },
  Case: {
    fields: [
      { name: 'AccountId', type: 'reference', referenceTo: ['Account'] },
      { name: 'ContactId', type: 'reference', referenceTo: ['Contact'] },
      { name: 'Subject', type: 'string' },
    ],
    childRelationships: [{ childSObject: 'CaseComment', field: 'ParentId', relationshipName: 'CaseComments' }],
  },
};

/** A connection whose describe answers per object, as the org would. */
const describeConnection = (): Connection =>
  ({
    sobject: (name: string) => ({
      describe: () => Promise.resolve(DESCRIBES[name] ?? { fields: [], childRelationships: [] }),
    }),
  }) as unknown as Connection;

const FLEXIPAGES = 'force-app/main/default/flexipages';
const CMDT = 'force-app/main/default/customMetadata';

describe('rflib audit accesslog sync', () => {
  const $$ = new TestContext();
  let workDir: string;

  beforeEach(async () => {
    stubSfCommandUx($$.SANDBOX);
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rflib-accesslog-'));
    await fs.promises.cp(SAMPLE_DIR, workDir, { recursive: true });
  });

  afterEach(async () => {
    $$.restore();
    await fs.promises.rm(workDir, { recursive: true, force: true });
  });

  const cmdtFile = (name: string): string => path.join(workDir, CMDT, `${name}.md-meta.xml`);

  describe('parsing', () => {
    it('collects components, properties, list properties and field items from every region', async () => {
      const filePath = path.join(workDir, FLEXIPAGES, 'Case_Record_Page.flexipage-meta.xml');
      const page = await parseFlexiPage(await fs.promises.readFile(filePath, 'utf8'), filePath);

      expect(page.name).to.equal('Case_Record_Page');
      expect(page.sobjectType).to.equal('Case');
      expect(page.type).to.equal('RecordPage');
      const dynamic = page.components.find((component) => component.identifier === 'lst_dynamicRelatedList');
      expect(dynamic?.properties.get('relatedListApiName')).to.equal('Milestones__r');
      expect(dynamic?.listProperties.get('adminFilters')).to.deep.equal([
        'Status__c|EQUALS|["Open","Late"]',
        'Hours__c|GREATER_THAN|2',
      ]);
      expect(page.fieldItems).to.deep.equal(['Record.ContactId', 'Record.Subject']);
      const container = page.components.find((component) => component.name === 'rflibAccessLogContainer');
      expect(container?.hasVisibilityRule).to.be.true;
    });

    it('rejects a file that is not a FlexiPage', async () => {
      try {
        await parseFlexiPage('<CustomObject/>', 'x.flexipage-meta.xml');
        expect.fail('expected an error');
      } catch (error) {
        expect((error as Error).message).to.include('is not a FlexiPage');
      }
    });

    it('reads and renders custom metadata records without losing values', async () => {
      const filePath = cmdtFile('rflib_Access_Log_Related.E2E_Account_Contacts');
      const content = await fs.promises.readFile(filePath, 'utf8');
      const record = await parseCmdtRecord(content, filePath);

      expect(record.type).to.equal('rflib_Access_Log_Related');
      expect(record.developerName).to.equal('E2E_Account_Contacts');
      expect(record.values.find((value) => value.field === 'Sort_Order__c')).to.deep.equal({
        field: 'Sort_Order__c',
        type: 'xsd:double',
        value: '2',
      });
      expect(renderCmdtRecord(record)).to.equal(content);
    });

    it('renders a missing value as nil', () => {
      const xml = renderCmdtRecord({
        type: 'rflib_Access_Log_Related',
        developerName: 'X',
        label: 'A & B',
        protected: false,
        values: [{ field: 'Conditions__c', type: 'xsd:string', value: undefined }],
      });
      expect(xml).to.include('<label>A &amp; B</label>');
      expect(xml).to.include('<value xsi:nil="true"/>');
    });

    it('reads a nil value as undefined', async () => {
      const record = await parseCmdtRecord(
        '<CustomMetadata xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance"><label>L</label><protected>false</protected><values><field>Conditions__c</field><value xsi:nil="true"/></values></CustomMetadata>',
        'rflib_Access_Log_Related.L.md-meta.xml'
      );
      expect(record.values[0].value).to.be.undefined;
    });
  });

  describe('helpers', () => {
    it('makes valid developer names', () => {
      expect(toDeveloperName('Case_Record_Page_Milestones__r')).to.equal('Case_Record_Page_Milestones');
      expect(toDeveloperName('1 bad--name')).to.equal('X_1_bad_name');
      const long = toDeveloperName('A_Very_Long_Record_Page_Name_For_Testing_Contacts');
      expect(long.length).to.be.at.most(40);
      expect(long).to.match(/^[A-Za-z][A-Za-z0-9_]*[A-Za-z0-9]$/);
      expect(long).to.not.include('__');
    });

    it('converts dynamic related list filters into conditions', () => {
      const result = convertAdminFilters([
        'Status__c|EQUALS|["Open","Late"]',
        'Type__c|EQUALS|["Single"]',
        'Hours__c|GREATER_THAN|2',
        'Name|NOT_EQUALS|Draft',
        'Name|CONTAINS|Test',
        'Stage__c|NOT_EQUALS|["A","B"]',
      ]);
      expect(result).to.deep.equal({
        conditions: [
          { id: 1, field: 'Status__c', operator: 'in', value: ['Open', 'Late'] },
          { id: 2, field: 'Type__c', operator: 'equals', value: 'Single' },
          { id: 3, field: 'Hours__c', operator: 'greaterThan', value: '2' },
          { id: 4, field: 'Name', operator: 'notEquals', value: 'Draft' },
          { id: 5, field: 'Name', operator: 'contains', value: 'Test' },
          { id: 6, field: 'Stage__c', operator: 'notIn', value: ['A', 'B'] },
        ],
      });
    });

    it('refuses filters it cannot convert', () => {
      expect(convertAdminFilters(['Due__c|LESS_THAN|TODAY']))
        .to.have.property('reason')
        .that.includes('relative date');
      expect(convertAdminFilters(['Due__c|WITHIN|5']))
        .to.have.property('reason')
        .that.includes('operator');
      expect(convertAdminFilters(['Hours__c|GREATER_THAN|["1","2"]']))
        .to.have.property('reason')
        .that.includes('one value');
    });

    it('resolves relationships from source before asking the org', async () => {
      const { conn, calls } = buildMockConnection({
        describe: () => ({
          childRelationships: [{ childSObject: 'Contact', field: 'AccountId', relationshipName: 'Contacts' }],
        }),
      });
      const resolver = new SchemaResolver(
        [
          {
            objectApiName: 'Milestone__c',
            fieldApiName: 'Case__c',
            referenceTo: ['Case'],
            relationshipName: 'Milestones',
          },
        ],
        conn
      );

      expect(await resolver.childRelationship('Case', 'Milestones__r')).to.deep.equal({
        childObject: 'Milestone__c',
        field: 'Case__c',
      });
      expect(calls.describes).to.deep.equal([]);
      expect(await resolver.childRelationship('Account', 'Contacts')).to.deep.equal({
        childObject: 'Contact',
        field: 'AccountId',
      });
      expect(await resolver.childRelationship('Account', 'Contacts')).to.deep.equal({
        childObject: 'Contact',
        field: 'AccountId',
      });
      expect(calls.describes).to.deep.equal(['Account']);
      expect(await resolver.lookupTarget('Milestone__c', 'Case__c')).to.equal('Case');
    });

    it('treats a failed describe as unresolved', async () => {
      const conn = {
        sobject: () => ({ describe: () => Promise.reject(new Error('no access')) }),
      } as unknown as Connection;
      const resolver = new SchemaResolver([], conn);
      expect(await resolver.childRelationship('Case', 'CaseComments')).to.be.undefined;
      expect(await resolver.lookupTarget('Case', 'AccountId')).to.be.undefined;
    });
  });

  describe('planning', () => {
    it('lists components it cannot resolve without an org', async () => {
      const result = await planAccessLogSync({ sourcepath: workDir });
      const casePage = result.pages.find((page) => page.flexiPage === 'Case_Record_Page');

      expect(casePage?.actions.map((action) => `${action.action} ${action.developerName}`)).to.deep.equal([
        'NEW Case_Record_Page',
        'NEW Case_Record_Page_Milestones',
      ]);
      expect(casePage?.unresolved.join('\n')).to.include(
        'CaseComments: relationship not found in source; add --target-org'
      );
      expect(casePage?.unresolved.join('\n')).to.include('relative date');
      expect(casePage?.unresolved.join('\n')).to.include('page layout');
      expect(casePage?.unresolved.join('\n')).to.include('custom component caseSummary');
      expect(casePage?.notes.join('\n')).to.include('page views are logged only when it shows');
    });

    it('builds child and parent entries with conditions, sort and limit', async () => {
      const result = await planAccessLogSync({
        sourcepath: workDir,
        connection: describeConnection(),
        includeFieldLookups: true,
      });
      const casePage = result.pages.find((page) => page.flexiPage === 'Case_Record_Page');
      const byName = new Map(casePage?.actions.map((action) => [action.developerName, action]));

      expect([...byName.keys()]).to.deep.equal([
        'Case_Record_Page',
        'Case_Record_Page_Milestones',
        'Case_Record_Page_CaseComments',
        'Case_Record_Page_AccountId',
        'Case_Record_Page_ContactId',
      ]);
      const milestones = byName.get('Case_Record_Page_Milestones')?.content ?? '';
      expect(milestones).to.include('<value xsi:type="xsd:string">Milestone__c</value>');
      expect(milestones).to.include('<value xsi:type="xsd:string">Case__c</value>');
      expect(milestones).to.include(
        '{"conditions":[{"id":1,"field":"Status__c","operator":"in","value":["Open","Late"]},{"id":2,"field":"Hours__c","operator":"greaterThan","value":"2"}],"orderBy":[{"field":"Due_Date__c","direction":"DESC"}],"limit":10}'
      );
      expect(milestones).to.include('Case_Record_Page|child|Milestones__r');
      expect(byName.get('Case_Record_Page_CaseComments')?.content).to.include('{"limit":6}');
      expect(byName.get('Case_Record_Page_AccountId')?.detail).to.equal('parent Account via Case.AccountId');
      expect(byName.get('Case_Record_Page_ContactId')?.content).to.include(
        '<value xsi:type="xsd:string">Parent</value>'
      );
      expect(result.summary).to.include({ new: 5, changed: 0, deleted: 0 });
    });

    it('leaves records maintained by hand alone', async () => {
      const result = await planAccessLogSync({ sourcepath: workDir, connection: describeConnection() });
      const accountPage = result.pages.find((page) => page.flexiPage === 'Account_Record_Page');
      expect(accountPage?.configName).to.equal('E2E_Account');
      expect(accountPage?.actions.map((action) => `${action.action} ${action.developerName}`)).to.deep.equal([
        'SKIPPED E2E_Account',
      ]);
    });

    it('names entries after the config and the relationship', async () => {
      const filePath = path.join(workDir, FLEXIPAGES, 'Account_Record_Page.flexipage-meta.xml');
      const page = await parseFlexiPage(await fs.promises.readFile(filePath, 'utf8'), filePath);
      page.components.push({
        name: 'force:relatedListSingleContainer',
        properties: new Map([['relatedListApiName', 'Contacts']]),
        listProperties: new Map(),
        hasVisibilityRule: false,
      });
      const desired = await buildDesiredPage(page, new SchemaResolver([], describeConnection()));
      expect(desired.related.map((entry) => entry.developerName)).to.deep.equal(['E2E_Account_Contacts']);
    });

    it('is stable once written, and reports changes and deletions afterwards', async () => {
      const first = await planAccessLogSync({ sourcepath: workDir, connection: describeConnection() });
      await applyAccessLogSync(first);
      expect(first.written).to.be.true;
      expect(fs.existsSync(cmdtFile('rflib_Access_Log_Related.Case_Record_Page_Milestones'))).to.be.true;

      const second = await planAccessLogSync({ sourcepath: workDir, connection: describeConnection() });
      expect(second.summary).to.include({ new: 0, changed: 0, deleted: 0 });

      const pagePath = path.join(workDir, FLEXIPAGES, 'Case_Record_Page.flexipage-meta.xml');
      const content = await fs.promises.readFile(pagePath, 'utf8');
      await fs.promises.writeFile(
        pagePath,
        content
          .replace('<value>10</value>', '<value>20</value>')
          .replace('<value>CaseComments</value>', '<value>Solutions</value>')
      );

      const third = await planAccessLogSync({ sourcepath: workDir, connection: describeConnection() });
      const actions = third.pages.find((page) => page.flexiPage === 'Case_Record_Page')?.actions ?? [];
      const milestones = actions.find((action) => action.developerName === 'Case_Record_Page_Milestones');
      expect(milestones?.action).to.equal('CHANGED');
      expect(milestones?.detail).to.include('Conditions__c');
      expect(actions.find((action) => action.developerName === 'Case_Record_Page_CaseComments')?.action).to.equal(
        'DELETE'
      );

      await applyAccessLogSync(third);
      expect(fs.existsSync(cmdtFile('rflib_Access_Log_Related.Case_Record_Page_CaseComments'))).to.be.false;
      expect(
        await fs.promises.readFile(cmdtFile('rflib_Access_Log_Related.Case_Record_Page_Milestones'), 'utf8')
      ).to.include('"limit":20');
    });

    it('removes the managed config of a deleted page, and keeps records maintained by hand', async () => {
      await applyAccessLogSync(
        await planAccessLogSync({ sourcepath: workDir, connection: describeConnection(), includeFieldLookups: true })
      );
      const contactPath = cmdtFile('rflib_Access_Log_Related.Case_Record_Page_ContactId');
      const handEdited = (await fs.promises.readFile(contactPath, 'utf8')).replace(
        '<value xsi:type="xsd:boolean">true</value>',
        '<value xsi:type="xsd:boolean">false</value>'
      );
      await fs.promises.writeFile(contactPath, handEdited);
      const pagePath = path.join(workDir, FLEXIPAGES, 'Case_Record_Page.flexipage-meta.xml');
      await fs.promises.rm(pagePath);

      const result = await planAccessLogSync({ sourcepath: workDir, pages: [pagePath] });
      const actions = result.pages[0].actions.map((action) => `${action.action} ${action.developerName}`);
      expect(actions).to.include('DELETE Case_Record_Page_Milestones');
      expect(actions).to.include('SKIPPED Case_Record_Page_ContactId');
      expect(actions).to.include('SKIPPED Case_Record_Page');
      expect(result.pages[0].notes[0]).to.include('remove it by hand');
    });

    it('limits the run to the listed pages and honours --exclude', async () => {
      const listed = await planAccessLogSync({
        sourcepath: workDir,
        pages: [path.join(workDir, FLEXIPAGES, 'Account_Record_Page.flexipage-meta.xml')],
      });
      expect(listed.pages.map((page) => page.flexiPage)).to.deep.equal(['Account_Record_Page']);

      const excluded = await planAccessLogSync({
        sourcepath: workDir,
        exclude: '**/Case_Record_Page.flexipage-meta.xml',
      });
      expect(excluded.pages.map((page) => page.flexiPage)).to.deep.equal(['Account_Record_Page']);
    });

    it('warns about a page with config but no access log component', async () => {
      const pagePath = path.join(workDir, FLEXIPAGES, 'Account_Record_Page.flexipage-meta.xml');
      const content = await fs.promises.readFile(pagePath, 'utf8');
      await fs.promises.writeFile(
        pagePath,
        content.replace(
          '<componentName>rflibAccessLogContainer</componentName>',
          '<componentName>force:highlightsPanel</componentName>'
        )
      );

      const result = await planAccessLogSync({ sourcepath: workDir });
      const accountPage = result.pages.find((page) => page.flexiPage === 'Account_Record_Page');
      expect(accountPage?.notes[0]).to.include('no access log component');
      expect(accountPage?.actions).to.deep.equal([]);
    });

    it('writes new records next to the existing access log records', async () => {
      await applyAccessLogSync(await planAccessLogSync({ sourcepath: workDir, connection: describeConnection() }));
      expect(fs.existsSync(cmdtFile('rflib_Access_Log_Page.Case_Record_Page'))).to.be.true;
    });
  });

  describe('command', () => {
    it('writes nothing with --dryrun', async () => {
      const result = await RflibAuditAccesslogSync.run(['--sourcepath', workDir, '--dryrun']);
      expect(result.written).to.be.false;
      expect(result.summary.new).to.equal(2);
      expect(fs.existsSync(cmdtFile('rflib_Access_Log_Page.Case_Record_Page'))).to.be.false;
    });

    it('writes the records without --dryrun', async () => {
      const result = await RflibAuditAccesslogSync.run(['--sourcepath', workDir, '--verbose']);
      expect(result.written).to.be.true;
      expect(fs.existsSync(cmdtFile('rflib_Access_Log_Page.Case_Record_Page'))).to.be.true;
    });

    it('fails with --check when the config is out of date, and passes once it is synced', async () => {
      try {
        await RflibAuditAccesslogSync.run(['--sourcepath', workDir, '--check']);
        expect.fail('expected the check to fail');
      } catch (error) {
        expect((error as Error).name).to.equal('AccessLogConfigOutOfSync');
      }
      expect(fs.existsSync(cmdtFile('rflib_Access_Log_Page.Case_Record_Page'))).to.be.false;

      await RflibAuditAccesslogSync.run(['--sourcepath', workDir]);
      const result = await RflibAuditAccesslogSync.run(['--sourcepath', workDir, '--check']);
      expect(result.summary.new + result.summary.changed + result.summary.deleted).to.equal(0);
    });
  });
});
