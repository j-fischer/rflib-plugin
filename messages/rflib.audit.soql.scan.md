# summary

Find Apex queries behind custom LWCs that are not audited, and swap builder queries to the audited wrapper.

# description

Reads each Lightning Web Component's JavaScript for Apex imports (@salesforce/apex/Class.method), finds that method in the project's Apex source, and follows the methods of the same class it calls, one level deep. Every query in those methods is sorted into one of four kinds:

- AUDITED: built with rflib_GovSOQL, so the RFLIB-GOV access log records it.
- BUILDER: built with rflib_SOQL. With --fix, the command swaps it to rflib_GovSOQL and retypes variables declared as rflib_SOQL to rflib_SOQL.Queryable. The wrapper has the same interface as the builder, so a wrong swap fails to compile.
- INLINE: an inline [SELECT ...] query. Reported only; --verbose shows a suggested builder version for simple queries.
- DYNAMIC: Database.query, Database.queryWithBinds or a count query. Reported only.

RFLIB's own classes are skipped. Aura components, Visualforce, flows, and Apex reached only from triggers, batch jobs or other classes are not scanned; calls into other classes of the project are listed as not followed.

# flags.sourcepath.summary

Root folder of the LWC and Apex source to scan.

# flags.sourcepath.description

The command searches this folder and its subfolders for LWC JavaScript files (in lwc folders, tests excluded) and Apex classes. Defaults to the current folder.

# flags.exclude.summary

Glob pattern of files to skip.

# flags.exclude.description

Files and folders that match this pattern are skipped, as in the instrument commands. Example: "**/legacy/**".

# flags.fix.summary

Swap builder queries to rflib_GovSOQL in place.

# flags.fix.description

Without this flag the command only reports. With it, every BUILDER query in the scanned methods is rewritten to rflib_GovSOQL.of(...), and local variables typed rflib_SOQL in those methods are retyped to rflib_SOQL.Queryable. Inline and dynamic queries are never rewritten. Class fields or return types declared as rflib_SOQL are not changed; the compiler reports them.

# flags.check.summary

Exit with code 1 when any unaudited query is found.

# flags.check.description

For CI: fails the build when a query behind a custom LWC is not audited. With --fix, only the queries that remain after the swap count.

# flags.verbose.summary

Show helper methods, suggested builder versions and the methods followed.

# flags.verbose.description

Adds the helper method each query was found in, a suggested rflib_GovSOQL version of simple inline queries, and the list of same-class methods the scan followed.

# error.unaudited

Some queries behind custom LWCs are not audited. Run "sf rflib audit soql scan --fix" for builder queries, and change inline and dynamic queries by hand.

# examples

- Report the queries behind custom LWCs in the force-app folder:

  <%= config.bin %> <%= command.id %> --sourcepath force-app

- Swap builder queries to the audited wrapper:

  <%= config.bin %> <%= command.id %> --sourcepath force-app --fix

- Show suggested builder versions of inline queries:

  <%= config.bin %> <%= command.id %> --sourcepath force-app --verbose

- Fail a CI build when an unaudited query is found:

  <%= config.bin %> <%= command.id %> --sourcepath force-app --check
