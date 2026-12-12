import * as path from 'node:path';
import { Messages, SfError } from '@salesforce/core';
import { SfCommand, Flags } from '@salesforce/sf-plugins-core';
import {
  applyAccessLogSync,
  hasChanges,
  planAccessLogSync,
  type AccessLogSyncResult,
  type PageSyncResult,
} from '../../../../shared/accessLogSync.js';

Messages.importMessagesDirectoryFromMetaUrl(import.meta.url);
const messages = Messages.loadMessages('rflib-plugin', 'rflib.audit.accesslog.sync');

export type RflibAuditAccesslogSyncResult = AccessLogSyncResult;

export default class RflibAuditAccesslogSync extends SfCommand<RflibAuditAccesslogSyncResult> {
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
    pages: Flags.string({
      char: 'p',
      multiple: true,
      delimiter: ',',
      summary: messages.getMessage('flags.pages.summary'),
      description: messages.getMessage('flags.pages.description'),
    }),
    exclude: Flags.string({
      char: 'e',
      summary: messages.getMessage('flags.exclude.summary'),
      description: messages.getMessage('flags.exclude.description'),
    }),
    dryrun: Flags.boolean({
      char: 'd',
      default: false,
      summary: messages.getMessage('flags.dryrun.summary'),
      description: messages.getMessage('flags.dryrun.description'),
    }),
    check: Flags.boolean({
      default: false,
      summary: messages.getMessage('flags.check.summary'),
      description: messages.getMessage('flags.check.description'),
    }),
    'target-org': Flags.optionalOrg({
      char: 'o',
      summary: messages.getMessage('flags.target-org.summary'),
      description: messages.getMessage('flags.target-org.description'),
    }),
    'include-field-lookups': Flags.boolean({
      default: false,
      summary: messages.getMessage('flags.include-field-lookups.summary'),
      description: messages.getMessage('flags.include-field-lookups.description'),
    }),
    verbose: Flags.boolean({
      char: 'v',
      default: false,
      summary: messages.getMessage('flags.verbose.summary'),
      description: messages.getMessage('flags.verbose.description'),
    }),
  };

  public async run(): Promise<RflibAuditAccesslogSyncResult> {
    const { flags } = await this.parse(RflibAuditAccesslogSync);
    const writeFiles = !flags.dryrun && !flags.check;

    this.spinner.start(`Reading record pages in ${flags.sourcepath}`);
    const result = await planAccessLogSync({
      sourcepath: flags.sourcepath,
      pages: flags.pages,
      exclude: flags.exclude,
      includeFieldLookups: flags['include-field-lookups'],
      connection: flags['target-org']?.getConnection(undefined),
    });
    this.spinner.stop();

    for (const page of result.pages) {
      this.logPage(page, flags.verbose);
    }

    const { summary } = result;
    const changes = hasChanges(result);
    if (changes && writeFiles) {
      await applyAccessLogSync(result);
    }

    const counts = `${summary.new} new, ${summary.changed} changed, ${summary.unchanged} unchanged, ${summary.deleted} to delete`;
    const skipped = summary.skipped > 0 ? `, ${summary.skipped} maintained by hand` : '';
    const outcome = result.written ? 'Files written.' : 'No files written.';
    this.log(
      `\nSummary: ${counts}${skipped}. ${result.pages.length === 0 ? 'No record page holds the access log component. ' : ''}${outcome}`
    );

    if (flags.check && changes) {
      throw new SfError(messages.getMessage('error.outOfSync'), 'AccessLogConfigOutOfSync', [], 1);
    }
    return result;
  }

  private logPage(page: PageSyncResult, verbose: boolean): void {
    this.log(`\nconfig ${page.configName ?? '(none)'} for page ${page.flexiPage}`);
    for (const action of page.actions) {
      const location = verbose && action.filePath ? `  [${path.relative(process.cwd(), action.filePath)}]` : '';
      this.log(`  ${action.action.padEnd(10)} ${action.developerName.padEnd(40)} ${action.detail}${location}`);
    }
    for (const item of page.unresolved) {
      this.log(`  ${'BY HAND'.padEnd(10)} ${item}`);
    }
    for (const note of page.notes) {
      this.log(`  ${'NOTE'.padEnd(10)} ${note}`);
    }
  }
}
