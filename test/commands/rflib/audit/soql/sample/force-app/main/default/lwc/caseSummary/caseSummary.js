import { LightningElement, wire } from 'lwc';
import getCase from '@salesforce/apex/CaseSummaryController.getCase';
import getLogs from '@salesforce/apex/rflib_LogArchiveController.getArchivedRecords';
export default class CaseSummary extends LightningElement {}
