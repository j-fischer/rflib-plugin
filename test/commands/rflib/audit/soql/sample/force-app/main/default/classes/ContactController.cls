public with sharing class ContactController {
    @AuraEnabled
    public static List<Contact> getContacts(Id accountId) {
        List<Contact> audited = rflib_GovSOQL.of(Contact.SObjectType).with(Contact.Id).toList();
        return Database.queryWithBinds('SELECT Id FROM Contact WHERE AccountId = :accountId', new Map<String, Object>{ 'accountId' => accountId }, AccessLevel.USER_MODE);
    }
}
