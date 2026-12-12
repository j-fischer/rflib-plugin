public with sharing class CaseSummaryController {
    // rflib_SOQL.of(Case.SObjectType) in a comment is not a query
    @AuraEnabled(cacheable=true)
    public static Case getCase(Id caseId) {
        rflib_SOQL query = rflib_SOQL.of(Case.SObjectType)
            .with(Case.Id, Case.Subject)
            .byId(caseId);
        List<CaseComment> comments = loadComments(caseId);
        String label = '[SELECT Id FROM Case]';
        AccountService.touch(caseId);
        return (Case) query.toObject();
    }

    private static List<CaseComment> loadComments(Id caseId) {
        if (caseId == null) {
            return new List<CaseComment>();
        }
        return [SELECT Id, CommentBody FROM CaseComment WHERE ParentId = :caseId ORDER BY CreatedDate DESC LIMIT 10];
    }

    private static void unused() {
        List<Case> cases = Database.query('SELECT Id FROM Case');
    }
}
