# summary

Build and sync the RFLIB-GOV access log config from your record pages.

# description

Reads every Lightning record page (FlexiPage) that holds the RFLIB-GOV access log component (rflibAccessLogContainer) and works out which related records the page shows, so that a page view can log them. It writes one rflib_Access_Log_Page record per page and one rflib_Access_Log_Related record per related list or related record:

- Single related lists and dynamic related lists become Child entries. The filters, sort order and row count of a dynamic related list become the entry's conditions, sort and limit.
- Related record components become Parent entries for the lookup they show.
- With --include-field-lookups, lookup fields in field sections (Dynamic Forms) become Parent entries too.

Relationships resolve from the object and field metadata in the project first. Standard relationships that are not in source need --target-org, so the command can ask the org's describe.

The command then compares the result with the existing records and marks each one NEW, CHANGED, UNCHANGED or DELETE. Records with Managed_By_Sync__c off are never changed or deleted, and only records for the pages in scope can be deleted, so a run on one page never removes another page's config. Components it cannot resolve, such as custom components or the layout-driven Related Lists component, are listed as BY HAND so a person can add an entry.

Deploy the written files with the usual deploy command. Pipelines that deploy the git delta produce the destructive changes for deleted files.

# flags.sourcepath.summary

Root folder for FlexiPages, object metadata and access log config records.

# flags.sourcepath.description

The command searches this folder and its subfolders for *.flexipage-meta.xml, *.field-meta.xml and the rflib_Access_Log_Page and rflib_Access_Log_Related custom metadata records. New records are written to the folder that already holds access log records, or to a customMetadata folder beside the page's flexipages folder. Defaults to the current folder.

# flags.pages.summary

Limit the run to these FlexiPage files.

# flags.pages.description

Comma-separated or repeated paths to *.flexipage-meta.xml files, for example the files staged in a pre-commit hook. A listed file that no longer exists means the page was deleted, and its sync-managed config is removed.

# flags.exclude.summary

Glob pattern of files to skip.

# flags.exclude.description

Pages and folders that match this pattern are skipped, as in the instrument commands. Example: "**/legacy/**".

# flags.dryrun.summary

Print what would change, and write nothing.

# flags.dryrun.description

Lists every record the sync would create, change or delete, together with the components that need a manual entry, without writing any file.

# flags.check.summary

Write nothing, and exit with code 1 when anything would change.

# flags.check.description

For CI: fails the build when the access log config is not in sync with the record pages, for example because the pre-commit hook was skipped.

# flags.target-org.summary

Org for describe calls on relationships that are not in source.

# flags.target-org.description

Standard relationships, such as Account to Contacts, are usually not in the project's source. The command asks this org's describe for them. Without an org, such related lists are listed as BY HAND.

# flags.include-field-lookups.summary

Also log lookup fields in field sections as parent access.

# flags.include-field-lookups.description

When on, every lookup field placed on the page with Dynamic Forms becomes a Parent entry, so a page view also logs the record the lookup points to. Off by default, because a lookup field usually shows only the parent's name.

# flags.verbose.summary

Show the file of every record.

# flags.verbose.description

Adds the path of each record file to the output.

# error.outOfSync

The access log config is out of sync with the record pages. Run "sf rflib audit accesslog sync" and commit the changed files.

# examples

- Show what the sync would change in the force-app folder:

  <%= config.bin %> <%= command.id %> --sourcepath force-app --dryrun

- Sync the config, and look up standard relationships in an org:

  <%= config.bin %> <%= command.id %> --sourcepath force-app --target-org my-org

- Sync only the pages staged in git, for example in a pre-commit hook:

  <%= config.bin %> <%= command.id %> --pages force-app/main/default/flexipages/Case_Record_Page.flexipage-meta.xml

- Fail a CI build when the config is out of date:

  <%= config.bin %> <%= command.id %> --sourcepath force-app --check
