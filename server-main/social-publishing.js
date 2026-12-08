const crypto=require("node:crypto");
const {readStoredSocialConnection}=require("./social-connections");
const clean=(value,max=500)=>String(value??"").trim().slice(0,max);
const graphVersion=()=>String(process.env.SOCIAL_META_GRAPH_VERSION||"v27.0").replace(/[^v0-9.]/g,"");
function platformError(body,fallback){return clean(body?.error?.message||body?.error_description||body?.message||fallback,360);}
async function jsonRequest(url,{method="GET",token,body,form}={}){
  const headers={};if(token)headers.Authorization=`Bearer ${token}`;
  if(form){headers["Content-Type"]="application/x-www-form-urlencoded";}
  else if(body)headers["Content-Type"]="application/json";
  const response=await fetch(url,{method,headers,body:form?new URLSearchParams(form):body?JSON.stringify(body):undefined,signal:AbortSignal.timeout(30000)});
  const data=await response.json().catch(()=>({}));
  if(!response.ok||data.error?.code&&data.error.code!=="ok"||data.error_description)throw Object.assign(new Error(platformError(data,"The social platform rejected this post.")),{status:502});
  return data;
}
async function metaPost(edge,pageToken,fields){
  return jsonRequest(`https://graph.facebook.com/${graphVersion()}/${edge}`,{method:"POST",token:pageToken,form:{...fields,access_token:pageToken}});
}
async function metaGet(edge,token,fields={}){
  const query=new URLSearchParams({...fields,access_token:token});return jsonRequest(`https://graph.facebook.com/${graphVersion()}/${edge}?${query}`,{token});
}
function campaignCaption(campaign){return [campaign.headline,campaign.caption,campaign.call_to_action].map(x=>clean(x,5000)).filter(Boolean).join("\n\n").slice(0,5000);}
function metaPage(auth){const pages=Array.isArray(auth.extra?.facebookPages)?auth.extra.facebookPages:[];if(pages.length!==1)throw Object.assign(new Error(pages.length?"More than one Facebook Page is connected. In Owner, reconnect Meta and select only the school Page before publishing.":"No Facebook Page was returned by Meta. Connect the school Page in Owner."),{status:409});if(!pages[0].id||!pages[0].accessToken)throw Object.assign(new Error("Meta did not return a usable school Page token. Reconnect the Meta account in Owner."),{status:409});return pages[0];}
async function permalinkMeta(id,token,fallback){try{const item=await metaGet(id,token,{fields:"permalink_url"});return clean(item.permalink_url,2000)||fallback;}catch{return fallback;}}
async function publishMeta(pool,campaign,media,target){
  const {row,auth}=await readStoredSocialConnection(pool,"meta"),page=metaPage(auth),text=campaignCaption(campaign),version=graphVersion();
  if(target==="Facebook"){
    let result;
    if(media?.url&&media.contentType.startsWith("image/"))result=await metaPost(`${page.id}/photos`,page.accessToken,{url:media.url,caption:text,published:"true"});
    else if(media?.url&&media.contentType.startsWith("video/"))result=await metaPost(`${page.id}/videos`,page.accessToken,{file_url:media.url,description:text,published:"true"});
    else result=await metaPost(`${page.id}/feed`,page.accessToken,{message:text});
    const postId=String(result.post_id||result.id||"");if(!postId)throw new Error("Facebook accepted the request but returned no post ID.");
    return {status:"published",postId,url:await permalinkMeta(postId,page.accessToken,`https://www.facebook.com/${encodeURIComponent(postId)}`)};
  }
  const linkedPages=(Array.isArray(auth.extra?.facebookPages)?auth.extra.facebookPages:[]).filter(x=>x.instagramId);
  if(linkedPages.length!==1)throw Object.assign(new Error(linkedPages.length?"More than one Instagram account is linked to Meta. In Owner, reconnect Meta with only the school Page selected.":"No Instagram business account linked to the connected Meta Page was found."),{status:409});
  if(!media?.url||(!media.contentType.startsWith("image/")&&!media.contentType.startsWith("video/")))throw Object.assign(new Error("Instagram requires an attached image or video before publishing."),{status:400});
  const instagramId=linkedPages[0].instagramId,fields=media.contentType.startsWith("video/")?{media_type:"REELS",video_url:media.url,caption:text,share_to_feed:"true"}:{image_url:media.url,caption:text};
  const container=await metaPost(`${instagramId}/media`,page.accessToken,fields),creationId=String(container.id||"");
  if(!creationId)throw new Error("Instagram accepted the media request but returned no publishing ID.");
  for(let attempt=0;attempt<8;attempt++){
    const status=await metaGet(creationId,page.accessToken,{fields:"status_code"});
    if(status.status_code==="ERROR")throw Object.assign(new Error("Instagram could not prepare this media. Check the format and try again."),{status:502});
    if(status.status_code==="FINISHED")return publishInstagramContainer(instagramId,creationId,page.accessToken);
    await new Promise(resolve=>setTimeout(resolve,1000));
  }
  return {status:"processing",publishId:creationId};
}
async function publishInstagramContainer(instagramId,creationId,token){
  const result=await metaPost(`${instagramId}/media_publish`,token,{creation_id:creationId});const id=String(result.id||"");if(!id)throw new Error("Instagram did not return a published media ID.");
  let url="";try{const item=await metaGet(id,token,{fields:"permalink"});url=clean(item.permalink,2000);}catch{}
  return {status:"published",postId:id,url};
}
async function creatorInfo(token){return jsonRequest("https://open.tiktokapis.com/v2/post/publish/creator_info/query/",{method:"POST",token,body:{}});}
async function getTikTokCreatorInfo(pool){
  const {auth}=await readStoredSocialConnection(pool,"tiktok"),token=String(auth.accessToken||"");
  if(!token)throw Object.assign(new Error("Reconnect the TikTok account in Owner."),{status:409});
  const response=await creatorInfo(token),creator=response.data||{},options=Array.isArray(creator.privacy_level_options)?creator.privacy_level_options:[];
  return {username:clean(creator.creator_username,100),nickname:clean(creator.creator_nickname,180),privacyOptions:options,commentDisabled:!!creator.comment_disabled,duetDisabled:!!creator.duet_disabled,stitchDisabled:!!creator.stitch_disabled,maxVideoDurationSec:Number(creator.max_video_post_duration_sec)||0,canPost:creator.creator_can_post!==false&&creator.can_post!==false};
}
async function tiktokStatus(token,publishId,username){
  const result=await jsonRequest("https://open.tiktokapis.com/v2/post/publish/status/fetch/",{method:"POST",token,body:{publish_id:publishId}}),data=result.data||{},status=String(data.status||"");
  if(status==="PUBLISH_COMPLETE"){
    const id=String(data.publicaly_available_post_id?.[0]||data.publicly_available_post_id?.[0]||"");
    return {status:"published",postId:id,url:id?(`https://www.tiktok.com/@${encodeURIComponent(username||"")}/video/${encodeURIComponent(id)}`):""};
  }
  if(status==="FAILED")return {status:"failed",error:clean(data.fail_reason||"TikTok could not publish this video.",360)};
  return {status:"processing"};
}
async function publishTikTok(pool,campaign,media,options={}){
  const {auth}=await readStoredSocialConnection(pool,"tiktok"),token=String(auth.accessToken||"");
  if(!token)throw Object.assign(new Error("Reconnect the TikTok account in Owner."),{status:409});
  if(!media?.buffer||!media.contentType.startsWith("video/"))throw Object.assign(new Error("TikTok direct publishing requires a video uploaded to the campaign from this portal."),{status:400});
  if(media.buffer.length<1||media.buffer.length>25*1024*1024)throw Object.assign(new Error("TikTok video uploads must be between 1 byte and 25 MB."),{status:413});
  const info=await creatorInfo(token),creator=info.data||{},privacy=Array.isArray(creator.privacy_level_options)?creator.privacy_level_options:[];
  if(creator.creator_can_post===false||creator.can_post===false)throw Object.assign(new Error("This TikTok account cannot publish right now. Try again later."),{status:409});
  const privacyLevel=clean(options.privacyLevel,40);
  if(!privacyLevel||!privacy.includes(privacyLevel))throw Object.assign(new Error("Choose a TikTok visibility option returned for the connected school account."),{status:400});
  if(options.consent!==true)throw Object.assign(new Error("Confirm TikTok’s Music Usage Confirmation before publishing."),{status:400});
  const maxDuration=Number(creator.max_video_post_duration_sec)||0,duration=Number(media.durationSeconds);
  if(!Number.isFinite(duration)||duration<=0)throw Object.assign(new Error("TikTok requires a video with readable duration metadata. Re-upload the video from the portal."),{status:400});
  if(maxDuration&&duration>maxDuration)throw Object.assign(new Error(`This video is longer than the connected TikTok account’s ${maxDuration}-second limit.`),{status:400});
  const yourBrand=options.brandOrganicToggle===true,brandedContent=options.brandContentToggle===true;
  if(options.disclosure===true&&!yourBrand&&!brandedContent)throw Object.assign(new Error("Choose whether the TikTok post promotes the school’s own brand or branded content."),{status:400});
  const title=campaignCaption(campaign).slice(0,2200),init=await jsonRequest("https://open.tiktokapis.com/v2/post/publish/video/init/",{method:"POST",token,body:{post_info:{title,privacy_level:privacyLevel,disable_comment:!!creator.comment_disabled||options.allowComment!==true,disable_duet:!!creator.duet_disabled||options.allowDuet!==true,disable_stitch:!!creator.stitch_disabled||options.allowStitch!==true,brand_organic_toggle:yourBrand,brand_content_toggle:brandedContent},source_info:{source:"FILE_UPLOAD",video_size:media.buffer.length,chunk_size:media.buffer.length,total_chunk_count:1}}});
  const publishId=String(init.data?.publish_id||""),uploadUrl=String(init.data?.upload_url||"");
  if(!publishId||!uploadUrl)throw new Error("TikTok did not return an upload session.");
  const uploaded=await fetch(uploadUrl,{method:"PUT",headers:{"Content-Type":media.contentType,"Content-Length":String(media.buffer.length),"Content-Range":`bytes 0-${media.buffer.length-1}/${media.buffer.length}`},body:media.buffer,signal:AbortSignal.timeout(60000)});
  if(!uploaded.ok)throw Object.assign(new Error("TikTok created the upload session but rejected the video file."),{status:502});
  return {status:"processing",publishId};
}
async function publishYouTube(pool,campaign,media){
  const {auth}=await readStoredSocialConnection(pool,"youtube"),token=String(auth.accessToken||"");
  if(!token)throw Object.assign(new Error("Reconnect the school YouTube channel in Owner."),{status:409});
  if(!media?.buffer||!media.contentType.startsWith("video/"))throw Object.assign(new Error("YouTube publishing requires a video uploaded to this campaign from the portal."),{status:400});
  if(media.buffer.length<1||media.buffer.length>25*1024*1024)throw Object.assign(new Error("YouTube campaign video uploads must be 25 MB or smaller."),{status:413});
  const boundary=`dipvtc-${crypto.randomBytes(18).toString("hex")}`,metadata=JSON.stringify({snippet:{title:clean(campaign.headline||campaign.title,100),description:campaignCaption(campaign),categoryId:"27"},status:{privacyStatus:"public"}});
  const preamble=Buffer.from(`--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n--${boundary}\r\nContent-Type: ${media.contentType}\r\nContent-Transfer-Encoding: binary\r\n\r\n`),ending=Buffer.from(`\r\n--${boundary}--\r\n`),body=Buffer.concat([preamble,media.buffer,ending]);
  const response=await fetch("https://www.googleapis.com/upload/youtube/v3/videos?uploadType=multipart&part=snippet,status&notifySubscribers=false",{method:"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":`multipart/related; boundary=${boundary}`,"Content-Length":String(body.length)},body,signal:AbortSignal.timeout(120000)}),data=await response.json().catch(()=>({}));
  if(!response.ok||data.error)throw Object.assign(new Error(platformError(data,"YouTube could not publish this video.")),{status:502});
  const id=String(data.id||"");if(!id)throw Object.assign(new Error("YouTube accepted no video ID for this campaign."),{status:502});
  return {status:"processing",publishId:id};
}
async function publishSocialCampaign({pool,campaign,media,platformOptions}){
  if(campaign.channel==="Facebook")throw Object.assign(new Error("Facebook campaigns are posted manually from the school Page."),{status:409});
  if(campaign.channel==="Instagram")return publishMeta(pool,campaign,media,"Instagram");
  if(campaign.channel==="TikTok")return publishTikTok(pool,campaign,media,platformOptions||{});
  if(campaign.channel==="YouTube")return publishYouTube(pool,campaign,media);
  throw Object.assign(new Error("Direct publishing is currently supported for Facebook, Instagram, TikTok and YouTube campaigns."),{status:409});
}
async function youtubeStatus(token,videoId){
  const data=await jsonRequest(`https://www.googleapis.com/youtube/v3/videos?part=status,processingDetails&id=${encodeURIComponent(videoId)}`,{token});
  const item=data.items?.[0];if(!item)return {status:"processing"};
  const processing=String(item.processingDetails?.processingStatus||""),upload=String(item.status?.uploadStatus||"");
  if(processing==="failed"||processing==="terminated"||upload==="failed"||upload==="rejected")return {status:"failed",error:"YouTube could not process this video. Check its format and try again."};
  if(processing&&processing!=="succeeded"||upload==="uploaded")return {status:"processing"};
  const id=String(item.id||videoId);return {status:"published",postId:id,url:`https://www.youtube.com/watch?v=${encodeURIComponent(id)}`};
}
async function checkSocialPublish({pool,provider,publishId}){
  if(provider==="tiktok"){
    const {row,auth}=await readStoredSocialConnection(pool,"tiktok"),token=String(auth.accessToken||"");let username=clean(row.account_info?.username||"",100);
    if(!username){try{username=clean((await creatorInfo(token)).data?.creator_username,100);}catch{}}
    return tiktokStatus(token,publishId,username);
  }
  if(provider==="youtube"){
    const {auth}=await readStoredSocialConnection(pool,"youtube");return youtubeStatus(String(auth.accessToken||""),publishId);
  }
  if(provider==="meta"){
    const {auth}=await readStoredSocialConnection(pool,"meta"),page=metaPage(auth),status=await metaGet(publishId,page.accessToken,{fields:"status_code"});
    if(status.status_code==="ERROR")return {status:"failed",error:"Instagram could not prepare this media. Check the format and try again."};
    if(status.status_code!=="FINISHED")return {status:"processing"};
    const linked=(auth.extra?.facebookPages||[]).filter(x=>x.instagramId);if(linked.length!==1)throw Object.assign(new Error("The connected Meta account no longer identifies one school Instagram account."),{status:409});
    return publishInstagramContainer(linked[0].instagramId,publishId,page.accessToken);
  }
  throw Object.assign(new Error("This platform does not have a pending post."),{status:409});
}
module.exports={publishSocialCampaign,checkSocialPublish,getTikTokCreatorInfo};
