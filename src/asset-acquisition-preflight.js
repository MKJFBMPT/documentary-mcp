import { evaluateAcquisitionRightsGate } from "./asset-rights-policy.js";
import { getMaxAcquisitionBytes, isSupportedAcquisitionMimeType, validateAllowedMediaUrl } from "./asset-acquisition-policy.js";
const ACTIVE_ACQUISITION_STATUSES=new Set(["requested","fetching","validating"]);
const STALE_ACQUISITION_MS=5*60*1000;
const RIGHTS_FAILURE_MESSAGES={
 visual_review_not_approved:"Candidate must be visually approved before acquisition.",
 rights_not_verified:"A current, explicitly user-confirmed verified rights review is required.",
 intended_use_mismatch:"The active rights review does not authorize this intended use.",
 rights_review_stale:"Candidate rights metadata changed after the recorded review; review it again."
};
function addBlocker(blockers,code,message){blockers.push({code,message});}
function addWarning(warnings,code,message){warnings.push({code,message});}
/** Pure evaluator: no media fetch and no D1/R2 access. */
export function evaluateAssetAcquisitionPreflight({candidate,activeReview,intendedUse,existingAcquisition=null,storedObjectCheck=undefined,nowMs=Date.now()}){
 const blockers=[],warnings=[];
 const assetType=candidate?.asset_type,maxBytes=getMaxAcquisitionBytes(assetType),assetTypeSupported=maxBytes!==null;
 if(!assetTypeSupported)addBlocker(blockers,"unsupported_media_type","Candidate media type is not supported for acquisition.");
 const rightsGateFailure=evaluateAcquisitionRightsGate(candidate??{},activeReview,intendedUse);
 if(rightsGateFailure)addBlocker(blockers,rightsGateFailure,RIGHTS_FAILURE_MESSAGES[rightsGateFailure]??"Rights review does not permit acquisition.");
 const mediaUrl=typeof candidate?.media_url==="string"?candidate.media_url.trim():"";
 let hostAllowed=false;
 if(!mediaUrl)addBlocker(blockers,"media_url_missing","Candidate does not have a direct media URL.");
 else {const u=validateAllowedMediaUrl(candidate.provider,mediaUrl);hostAllowed=u.ok;if(!u.ok)addBlocker(blockers,u.code,u.message);}
 const rawMime=typeof candidate?.mime_type==="string"?candidate.mime_type.trim():"";
 const mimeType=rawMime?rawMime.split(";")[0].trim().toLowerCase():null;
 let mimeSupported=null;
 if(!mimeType)addWarning(warnings,"mime_metadata_missing","Provider MIME metadata is missing; upstream MIME and file signature will be checked during acquisition.");
 else {mimeSupported=isSupportedAcquisitionMimeType(assetType,mimeType);if(!mimeSupported)addBlocker(blockers,"unsupported_candidate_mime","Candidate MIME type is not supported for acquisition.");}
 let fileSizeBytes=null,fileSizeWithinLimit=null;
 const rawSize=candidate?.file_size_bytes;
 if(rawSize===null||rawSize===undefined||rawSize==="")addWarning(warnings,"file_size_metadata_missing","Provider file-size metadata is missing; streaming byte limits remain enforced during acquisition.");
 else {fileSizeBytes=Number(rawSize);if(!Number.isSafeInteger(fileSizeBytes)||fileSizeBytes<=0)addBlocker(blockers,"invalid_file_size_metadata","Provider file-size metadata is invalid.");else if(maxBytes!==null){fileSizeWithinLimit=fileSizeBytes<=maxBytes;if(!fileSizeWithinLimit)addBlocker(blockers,"file_too_large","Known file size exceeds the configured acquisition byte limit.");}}
 const acquisitionState=existingAcquisition?.status??"none";
 let existingObjectVerified=null,alreadyStored=false;
 if(existingAcquisition?.status==="stored"){
  if(storedObjectCheck===undefined)addBlocker(blockers,"stored_object_not_checked","Previously stored object has not been verified.");
  else if(storedObjectCheck===null)addBlocker(blockers,"stored_object_missing","Previous acquisition is marked stored, but its R2 object is missing.");
  else if(storedObjectCheck.error)addBlocker(blockers,"stored_object_verification_failed","R2 object verification failed; manual reconciliation is required.");
  else {
   const expectedBytes=Number(existingAcquisition.byte_count);
   const sizeMatches=Number.isSafeInteger(expectedBytes)&&expectedBytes>0&&storedObjectCheck.size===expectedBytes;
   const expectedType=typeof existingAcquisition.content_type==="string"?existingAcquisition.content_type:null;
   const typeMatches=Boolean(expectedType)&&(storedObjectCheck.contentType??null)===expectedType;
   existingObjectVerified=Boolean(sizeMatches&&typeMatches);
   if(!sizeMatches)addBlocker(blockers,"stored_object_size_mismatch","Stored R2 object size does not match the acquisition record.");
   if(!typeMatches)addBlocker(blockers,"stored_object_content_type_mismatch","Stored R2 object Content-Type does not match the acquisition record.");
   alreadyStored=existingObjectVerified;
  }
 } else if(ACTIVE_ACQUISITION_STATUSES.has(acquisitionState)){
  const updatedAt=Date.parse(String(existingAcquisition.updated_at??""));
  if(!Number.isFinite(updatedAt))addBlocker(blockers,"acquisition_in_progress","An earlier acquisition attempt is active and its timestamp cannot be verified.");
  else if(nowMs-updatedAt<=STALE_ACQUISITION_MS)addBlocker(blockers,"acquisition_in_progress","An acquisition attempt for this candidate and rights review is already in progress.");
  else addWarning(warnings,"stale_acquisition_attempt","A previous attempt appears stale; the acquisition tool will recover it before retrying.");
 } else if(["failed","blocked","cancelled"].includes(acquisitionState)){
  addWarning(warnings,"previous_attempt_exists","A previous acquisition attempt ended as "+acquisitionState+"; a new attempt may be possible after all checks pass.");
 }
 const status=blockers.length>0?"BLOCKED":alreadyStored?"ALREADY_STORED":"READY";
 return {candidateId:candidate?.id??null,status,blockers,warnings,maxBytes,knownFileSizeBytes:fileSizeBytes,
  checks:{assetTypeSupported,visualAndRightsGate:rightsGateFailure===null,rightsGateFailure,mediaUrlPresent:Boolean(mediaUrl),providerHostAllowed:hostAllowed,mimeType,mimeSupported,fileSizeWithinLimit,acquisitionState,existingObjectVerified}};
}
