import { Messages, SfError } from '@salesforce/core';
import { SfCommand, Flags } from '@salesforce/sf-plugins-core';
import {
  scanLwcQueries,
  type FoundQuery,
  type ScannedMethod,
  type SoqlScanResult,
} from '../../../../shared/apexQueryScan.js';

const outcomeOf = (query: FoundQuery): string => {
  if (query.kind === 'AUDITED') return '';
  if (query.kind === 'BUILDER') return query.fixed ? 'swapped to rflib_GovSOQL' : 'fixable: swap to rflib_GovSOQL';
  return 'report only';
};

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('rflib-plugin', 'rflib.audit.soql.scan');

export type RflibAuditSoqlScanResult = SoqlScanResult;

export default class RflibAuditSoqlScan extends SfCommand<RflibAuditSoqlScanResult> {
  public static readonly summary = messages.getMessage('summary');
  public static readonly description = messages.getMessage('description');
  public static readonly examples = messages.getMessages('examples');

  public static readonly flags = {
    sourcepath: Flags.string({
      char: 's',
      default: '.',
      summary: messages.getMessage('flags.sourcepath.summary'),
      description: messages.getMessage('flags.sourcepath.description'),
    }),
    exclude: Flags.string({
      char: 'e',
      summary: messages.getMessage('flags.exclude.summary'),
      description: messages.getMessage('flags.exclude.description'),
    }),
    fix: Flags.boolean({
      default: false,
      summary: messages.getMessage('flags.fix.summary'),
      description: messages.getMessage('flags.fix.description'),
    }),
    check: Flags.boolean({
      default: false,
      summary: messages.getMessage('flags.check.summary'),
      description: messages.getMessage('flags.check.description'),
    }),
    verbose: Flags.boolean({
      char: 'v',
      default: false,
      summary: messages.getMessage('flags.verbose.summary'),
      description: messages.getMessage('flags.verbose.description'),
    }),
  };

  public async run(): Promise<RflibAuditSoqlScanResult> {
    const { flags } = await this.parse(RflibAuditSoqlScan);

    this.spinner.start(`Scanning LWC Apex calls in ${flags.sourcepath}`);
    const result = await scanLwcQueries({ sourcepath: flags.sourcepath, exclude: flags.exclude, fix: flags.fix });
    this.spinner.stop();

    for (const method of result.methods) {
      this.logMethod(method, flags.verbose);
    }

    const { summary } = result;
    const fixedPart = flags.fix ? `${summary.fixed} swapped to rflib_GovSOQL` : `${summary.fixable} fixable`;
    const written =
      result.modifiedFiles.length > 0 ? `${result.modifiedFiles.length} files changed.` : 'No files written.';
    this.log(
      `\nSummary: ${summary.queries} queries in ${summary.methods} methods: ${summary.audited} audited, ${fixedPart}, ${summary.byHand} to change by hand. ${written}`
    );

    if (flags.check && summary.fixable + summary.byHand > 0) {
      throw new SfError(messages.getMessage('error.unaudited'), 'UnauditedQueries', [], 1);
    }
    return result;
  }

  private logMethod(method: ScannedMethod, verbose: boolean): void {
    this.log(`\nLWC ${method.components.join(', ')} -> ${method.className}.${method.methodName}`);
    if (method.problem) {
      this.log(`  ${'SKIPPED'.padEnd(9)} ${method.problem}`);
      return;
    }
    if (method.queries.length === 0) {
      this.log(`  ${'NONE'.padEnd(9)} no queries found`);
    }
    for (const query of method.queries) {
      this.log(
        `  ${query.kind.padEnd(9)} ${`line ${query.line}`.padEnd(9)} ${query.snippet.padEnd(42)} ${outcomeOf(query)}`
      );
      if (verbose && query.methodName.toLowerCase() !== method.methodName.toLowerCase()) {
        this.log(`            in ${query.methodName}`);
      }
      if (verbose && query.suggestion) {
        this.log(`            suggested: ${query.suggestion}`);
      }
    }
    if (verbose && method.followed.length > 0) {
      this.log(`  followed: ${method.followed.join(', ')}`);
    }
    if (method.notFollowed.length > 0) {
      this.log(`  not followed: ${method.notFollowed.join(', ')}`);
    }
  }
}
