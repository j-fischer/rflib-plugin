import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect } from 'chai';
import { TestContext } from '@salesforce/core/testSetup';
import { stubSfCommandUx } from '@salesforce/sf-plugins-core';
import RflibAuditSoqlScan from '../../../../../src/commands/rflib/audit/soql/scan.js';
import {
  applyEdits,
  findApexImports,
  findMethods,
  maskApex,
  scanLwcQueries,
  suggestBuilder,
} from '../../../../../src/shared/apexQueryScan.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const SAMPLE_DIR = path.join(__dirname, 'sample');
const CLASSES = 'force-app/main/default/classes';

describe('rflib audit soql scan', () => {
  const $$ = new TestContext();
  let workDir: string;

  beforeEach(async () => {
    stubSfCommandUx($$.SANDBOX);
    workDir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'rflib-soqlscan-'));
    await fs.promises.cp(SAMPLE_DIR, workDir, { recursive: true });
  });

  afterEach(async () => {
    $$.restore();
    await fs.promises.rm(workDir, { recursive: true, force: true });
  });

  describe('helpers', () => {
    it('masks comments and strings but keeps positions and line breaks', () => {
      const code = "String a = 'x[SELECT]'; // rflib_SOQL.of(\n/* [SELECT\nId] */ Integer b;";
      const masked = maskApex(code);
      expect(masked.length).to.equal(code.length);
      expect(masked).to.not.include('SELECT');
      expect(masked).to.not.include('rflib_SOQL');
      expect(masked.split('\n').length).to.equal(code.split('\n').length);
      expect(masked).to.include('Integer b;');
    });

    it('handles escaped quotes in strings', () => {
      expect(maskApex("String a = 'it\\'s [SELECT'; Integer b;")).to.not.include('SELECT');
    });

    it('finds method declarations but not control statements or calls', () => {
      const masked = maskApex(
        'public class A {\n  @AuraEnabled(cacheable=true)\n  public static List<Case> getCases(Id x) {\n    if (x == null) { return null; }\n    for (Integer i = 0; i < 1; i++) { helper(i); }\n    return null;\n  }\n  private static void helper(Integer i) { }\n}'
      );
      const methods = findMethods(masked);
      expect([...methods.keys()]).to.deep.equal(['getcases', 'helper']);
    });

    it('reads Apex imports, with and without a namespace', () => {
      const js =
        'import a from \'@salesforce/apex/CaseController.getCase\';\nimport b from "@salesforce/apex/ns.OtherController.load";';
      expect(findApexImports(js, 'cmp')).to.deep.equal([
        { component: 'cmp', className: 'CaseController', methodName: 'getCase' },
        { component: 'cmp', className: 'OtherController', methodName: 'load' },
      ]);
    });

    it('suggests a builder version of simple inline queries only', () => {
      expect(suggestBuilder('[SELECT Id, Name FROM Account WHERE OwnerId = :userId ORDER BY Name LIMIT 5]')).to.equal(
        'rflib_GovSOQL.of(Account.SObjectType).with(Account.Id, Account.Name).whereAre(rflib_SOQL.Filter.with(Account.OwnerId).equal(userId)).orderBy(Account.Name).setLimit(5).toList()'
      );
      expect(suggestBuilder('[SELECT A, B, C, D, E, F FROM Account]')).to.include(
        '.with(new List<SObjectField>{ Account.A'
      );
      expect(suggestBuilder('[SELECT Id, Owner.Name FROM Account]')).to.be.undefined;
      expect(suggestBuilder("[SELECT Id FROM Account WHERE Name = 'x']")).to.be.undefined;
    });

    it('applies edits from the end and ignores duplicates', () => {
      const edits = [
        { start: 0, end: 1, text: 'X' },
        { start: 4, end: 5, text: 'YY' },
        { start: 0, end: 1, text: 'X' },
      ];
      expect(applyEdits('abcdef', edits)).to.equal('XbcdYYf');
    });
  });

  describe('scanning', () => {
    it('sorts the queries behind each LWC method', async () => {
      const result = await scanLwcQueries({ sourcepath: workDir });
      const byName = new Map(result.methods.map((method) => [`${method.className}.${method.methodName}`, method]));

      expect([...byName.keys()]).to.deep.equal([
        'CaseSummaryController.getCase',
        'ContactController.getContacts',
        'MissingController.doIt',
      ]);

      const getCase = byName.get('CaseSummaryController.getCase');
      expect(getCase?.components).to.deep.equal(['caseSummary', 'contactList']);
      expect(getCase?.queries.map((query) => `${query.kind} ${query.methodName} ${query.line}`)).to.deep.equal([
        'BUILDER getCase 5',
        'INLINE loadComments 18',
      ]);
      expect(getCase?.followed).to.deep.equal(['loadComments']);
      expect(getCase?.notFollowed).to.deep.equal(['AccountService.touch']);
      expect(getCase?.queries[1].suggestion).to.include('rflib_GovSOQL.of(CaseComment.SObjectType)');

      expect(byName.get('ContactController.getContacts')?.queries.map((query) => query.kind)).to.deep.equal([
        'AUDITED',
        'DYNAMIC',
      ]);
      expect(byName.get('MissingController.doIt')?.problem).to.equal('class not found in source');

      expect(result.summary).to.deep.equal({ methods: 3, queries: 4, audited: 1, fixable: 1, fixed: 0, byHand: 2 });
      expect(result.modifiedFiles).to.deep.equal([]);
    });

    it('skips RFLIB classes and LWC tests', async () => {
      const result = await scanLwcQueries({ sourcepath: workDir });
      const names = result.methods.map((method) => method.className);
      expect(names).to.not.include('rflib_LogArchiveController');
      expect(names).to.not.include('TestOnlyController');
    });

    it('reports a method that is not in the class', async () => {
      const lwcPath = path.join(workDir, 'force-app/main/default/lwc/caseSummary/caseSummary.js');
      await fs.promises.appendFile(lwcPath, "import gone from '@salesforce/apex/ContactController.gone';\n");
      const result = await scanLwcQueries({ sourcepath: workDir });
      expect(result.methods.find((method) => method.methodName === 'gone')?.problem).to.equal(
        'method not found in the class'
      );
    });

    it('swaps builder queries and retypes their variables with fix', async () => {
      const classPath = path.join(workDir, CLASSES, 'CaseSummaryController.cls');
      const result = await scanLwcQueries({ sourcepath: workDir, fix: true });

      expect(result.summary).to.include({ fixable: 0, fixed: 1 });
      expect(result.modifiedFiles).to.deep.equal([classPath]);
      const updated = await fs.promises.readFile(classPath, 'utf8');
      expect(updated).to.include('rflib_SOQL.Queryable query = rflib_GovSOQL.of(Case.SObjectType)');
      expect(updated).to.include('// rflib_SOQL.of(Case.SObjectType) in a comment is not a query');

      const again = await scanLwcQueries({ sourcepath: workDir });
      expect(again.summary).to.include({ audited: 2, fixable: 0 });
    });

    it('honours --exclude', async () => {
      const result = await scanLwcQueries({ sourcepath: workDir, exclude: '**/contactList/**' });
      expect(result.methods.map((method) => method.methodName)).to.deep.equal(['getCase']);
    });
  });

  describe('command', () => {
    it('reports without changing files', async () => {
      const classPath = path.join(workDir, CLASSES, 'CaseSummaryController.cls');
      const before = await fs.promises.readFile(classPath, 'utf8');
      const result = await RflibAuditSoqlScan.run(['--sourcepath', workDir, '--verbose']);
      expect(result.summary.queries).to.equal(4);
      expect(await fs.promises.readFile(classPath, 'utf8')).to.equal(before);
    });

    it('fails with --check while unaudited queries remain', async () => {
      try {
        await RflibAuditSoqlScan.run(['--sourcepath', workDir, '--check', '--fix']);
        expect.fail('expected the check to fail');
      } catch (error) {
        expect((error as Error).name).to.equal('UnauditedQueries');
      }
    });

    it('passes --check when every query is audited', async () => {
      const result = await RflibAuditSoqlScan.run([
        '--sourcepath',
        workDir,
        '--check',
        '--exclude',
        '**/{contactList,ContactController.cls,CaseSummaryController.cls}',
      ]);
      expect(result.summary.fixable + result.summary.byHand).to.equal(0);
    });
  });
});
