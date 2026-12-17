import {canEnrollDriveText,makeDriveTextSync,requestDriveToken} from './google-drive-text.js?v=11-preserve-checks';
import {BEIJING,CAPTIONER_MODEL,transcribeCaptioner,formatTranscript} from './captioner.js?v=159';
import {get,normalizedPCM,wave,set,batch,openDB,storageError,hashFile,MAX_FILE,path} from './browser-platform.js?v=20261119-ui-parity1';
import {PROXY,Queue,Services,httpURL,aliyunAudioBase,parseName,fieldText,displayedGroupSuggestion,recordSnapshot,suggestedFollowUp,recencyGuard,validateDraft} from './core.js?v=20261215-captioner';
const $=id=>document.getElementById(id);
const appVersion = new URL(import.meta.url).searchParams.get('v');
if (appVersion) {
  const localPreview = ['127.0.0.1', 'localhost', '[::1]'].includes(location.hostname);
  const versionLabel = $('app-version');
  versionLabel.textContent = `当前版本 · ${appVersion} · ${localPreview ? '本地测试版' : '正式网页'}`;
  versionLabel.hidden = false;
}
class WebServices extends Services{
  async transcribe(file,checkpoint={}){
    if(this.settings.audioProvider!=='aliyun'||this.settings.audioModel!==CAPTIONER_MODEL)return super.transcribe(file,checkpoint);
    const result=await transcribeCaptioner({base:BEIJING,key:this.keys.audio,file,readFile:get,normalizedPCM,wave,checkpoint});
    return formatTranscript(result.segments);
  }
}
const defaults={proxy:PROXY,audioProvider:'aliyun',audioBase:'https://dashscope.aliyuncs.com/api/v1',audioModel:'qwen-audio-3.1-asr-flash',textBase:'https://dashscope.aliyuncs.com/compatible-mode/v1',textModel:'qwen-plus',autoWrite:false};
let settings,queue,keys={audio:'',text:''},busyOperation=null,ready=false,lastError='',backupAt=null;
const listeners=[];
function publish(items=queue?.publicItems()||[]){
  const running=!!busyOperation||!!queue?.running;
  const operation=queue?.running?queue.operation:busyOperation;
  const stopMode=queue?.running&&['analysis','resummarizing','saving'].includes(operation)
    ?'batch' :['connecting-drive','syncing','clearing-trash','inspecting-drive-conflict','resolving-drive-conflict'].includes(busyOperation)?'drive':null;
  const analysisProgress=!busyOperation&&queue?.operation==='analysis'?queue.analysisProgress:null;
  for(const fn of listeners)fn({items,running,operation,stopMode,analysisProgress});
}
function idle(){if(!ready)throw Error(lastError||'正在打开本地数据库，请稍后重试');if(storageError)throw storageError;if(!!busyOperation||queue.running)throw Error('请等待当前操作结束');
  backgroundSync?.controller.abort();
}
function checkSettings(raw){const next={audioProvider:raw.audioProvider==='aliyun'?'aliyun':'openai',proxy:PROXY,autoWrite:false};for(const k of ['audioBase','textBase'])next[k]=httpURL(raw[k]);for(const k of ['audioModel','textModel']){next[k]=String(raw[k]||'').trim();if(!next[k]||next[k].length>160)throw Error('请填写有效的模型名称');}if(next.audioModel==='qwen3-asr-flash')next.audioModel='qwen-audio-3.1-asr-flash';if(next.audioProvider==='aliyun')next.audioBase=aliyunAudioBase(next.audioBase);return next;}
function chooseFile(accept,multiple=false){return new Promise(resolve=>{const input=document.createElement('input');input.type='file';input.accept=accept;input.multiple=multiple;input.hidden=true;document.body.append(input);const finish=files=>{input.remove();resolve(files);};input.onchange=()=>finish([...input.files]);input.oncancel=()=>finish([]);input.click();});}
async function withBusy(operation,fn){idle();busyOperation=operation;publish();try{return await fn();}finally{busyOperation=null;publish();}}
let driveTextClient=null,driveTextAccount,driveOperation=null,driveAutoPaused=false,driveNotice="";
let backgroundSync=null,driveRetryAt=0,driveFailures=0;
function isTemporaryDriveError(error){
  return error.code==='DRIVE_NETWORK'||error.name==='TimeoutError'||
    error.status===429||(error.status>=500&&error.status<600);
}
function clearDriveNotice(){
  if(driveNotice&&$('notice').textContent===driveNotice)$('notice').textContent='';
  driveNotice='';
}
async function runDriveOperation(operation, timeout, work) {
  if(backgroundSync){
    backgroundSync.controller.abort();
    await backgroundSync.promise;
  }
  return withBusy(operation,async()=>{
    clearDriveNotice();
    const controller=new AbortController();
    driveOperation=controller;
    $('drive-text-cancel').hidden=false;
    const timer=setTimeout(()=>controller.abort(Error(operation==='connecting-drive'
      ? '等待 Google 授权超时，请确认登录弹窗已打开，再重新连接。'
      : 'Google Drive 操作超时，请检查网络后重试。')),timeout);
    try{return await work(controller.signal);}
    catch(error){
      driveAutoPaused=true;
      if(error.status===401)connectDriveText(null);
      showDriveStatus(error.message);
      driveNotice=error.message;
      $('notice').textContent=driveNotice;
      throw error;
    }finally{
      clearTimeout(timer);
      driveOperation=null;
      $('drive-text-cancel').hidden=true;
    }
  });
}
function cancelDriveOperation(){
  driveOperation?.abort(Error('已取消 Google Drive 操作，可在「连接与设置」中重试。'));
}
function syncWithDrive(){
  return runDriveOperation('syncing',45_000,syncDriveText);
}
function showDriveStatus(message){$('drive-text-status').textContent=message;}
let driveConflictDetails=[];
const conflictStatus={
  done:'已归档',ready:'待保存',review:'需核对',queued:'待分析',error:'失败',
  ambiguous:'匹配有歧义',awaiting_link:'待关联客户',uncertain:'需确认结果'
};
function conflictFields(item){
  return [
    ['状态',item.trashedAt?'回收站':conflictStatus[item.status]||item.status],
    ['客户',item.customer],
    ['录音',item.filename],
    ['一句话',item.draft?.latest_summary],
    ['详细跟进日志',item.draft?.summary],
    ['下次跟进日期',item.draft?.next_date],
    ['下次跟进目的',item.draft?.next_purpose],
    ['特殊提醒日期',item.draft?.reminder_date],
    ['特殊提醒事项',item.draft?.reminder_note],
    ['意向',item.draft?.intent],
    ['客群',item.manualSelections?.customer_group?.value??item.groupChoice??item.groupApproved??item.draft?.customer_group],
    ['留学报备',item.manualSelections?.study_abroad?.value],
    ['是否自有',item.manualSelections?.ownership?.value]
  ];
}
function conflictDifference(local, remote, label){
  const section=document.createElement('section');
  const title=document.createElement('h4');
  title.textContent=label;
  section.append(title);
  const before=new Map(conflictFields(local));
  for(const [field,value] of conflictFields(remote)){
    const previous=before.get(field);
    if((previous??'')===(value??''))continue;
    const line=document.createElement('p');
    line.textContent=`${field} · 本机：${previous||'空白'} / 云端：${value||'空白'}`;
    section.append(line);
  }
  if(local.transcript!==remote.transcript){
    const line=document.createElement('p');
    line.textContent='转写原文不同，可分别展开原文核对。';
    section.append(line);
  }
  if(section.childElementCount===1){
    const line=document.createElement('p');
    line.textContent='以上显示字段一致。版本历史或其他同步字段可能不同。';
    section.append(line);
  }
  return section;
}
function conflictVersion(label, item) {
  const section=document.createElement('section');
  const title=document.createElement('h4');
  title.textContent=label;
  section.append(title);
  for(const [label,value] of conflictFields(item)){
    if(!value)continue;
    const line=document.createElement('p');
    line.textContent=`${label} · ${value}`;
    section.append(line);
  }
  if(item.transcript){
    const details=document.createElement('details');
    const summary=document.createElement('summary');
    const transcript=document.createElement('pre');
    summary.textContent='查看转写原文';
    transcript.textContent=item.transcript;
    details.append(summary,transcript);
    section.append(details);
  }
  return section;
}
function conflictChoice(conflict, choice, label, item, feedback){
  const button=document.createElement('button');
  button.type='button';
  button.textContent=label;
  button.onclick=async()=>{
    const name=item.customer||item.filename;
    const location=item.trashedAt?'保留在回收站':item.status==='done'?'保留在已归档':'回到待处理';
    if(!confirm(`「${name}」${label}并${location}？选定的版本将用于网页和 Google Drive 同步。此操作不会改动飞书 CRM。`))return;
    button.disabled=true;
    try{
      await runDriveOperation('resolving-drive-conflict',45_000,async signal=>{
        const current=queue.items.find(row=>row.id===conflict.id);
        const next=await driveTextClient.resolveConflict(conflict,current,choice,signal);
        const items=current?queue.items.map(row=>row.id===next.id?next:row):[...queue.items,next];
        await saveDriveItems(items,[]);
        queue.candidateCache.delete(next.id);
        const remaining=driveConflictDetails.filter(row=>row.id!==conflict.id);
        showDriveConflicts(remaining);
        showDriveStatus(remaining.length?`已处理 1 条冲突，还有 ${remaining.length} 条待核对。`:'已处理同步冲突。');
      });
    }catch(error){
      button.disabled=false;
      feedback.textContent=error.message;
    }
  };
  return button;
}
function showDriveConflicts(conflicts){
  driveConflictDetails=conflicts;
  const panel=$('drive-text-conflicts');
  const list=$('drive-text-conflict-list');
  panel.hidden=!conflicts.length;
  if(panel.hidden)panel.open=false;
  list.replaceChildren();
  let pendingRead=Promise.resolve();
  for(const [index,conflict] of conflicts.entries()){
    const {item,heads}=conflict;
    const row=document.createElement('details');
    const summary=document.createElement('summary');
    const feedback=document.createElement('p');
    const versions=document.createElement('div');
    summary.textContent=[item?.customer||item?.filename||`冲突记录 ${index+1}`,item?.meta?.date,item?.trashedAt?'回收站':''].filter(Boolean).join(' · ');
    feedback.className='hint';
    feedback.setAttribute('role','status');
    row.append(summary,feedback,versions);
    if(item)versions.append(conflictVersion('本机版本',item));
    list.append(row);
    if(!heads.length){
      feedback.textContent='上次检查未找到云端版本。';
      if(item?.transcript?.trim())row.append(conflictChoice(conflict,'local','保留本机',item,feedback));
      continue;
    }
    let loading=false, loaded=false;
    const retry=document.createElement('button');
    retry.type='button';
    retry.textContent='重试读取云端版本';
    retry.hidden=true;
    row.append(retry);
    async function inspect(){
      if(!row.isConnected || !row.open)return;
      try{
        const cloud=await runDriveOperation('inspecting-drive-conflict',45_000,signal=>driveTextClient.inspectConflict(conflict,signal));
        const differences=document.createElement('div');
        const actions=document.createElement('div');
        actions.className='drive-conflict-actions';
        if(item?.transcript?.trim())actions.append(conflictChoice(conflict,'local','保留本机',item,feedback));
        for(const [i,version] of cloud.entries()){
          const label=cloud.length===1?'云端版本':`云端版本 ${i+1}`;
          if(item)differences.append(conflictDifference(item,version,cloud.length===1?'本机与云端的差异':`与${label}的差异`));
          versions.append(conflictVersion(label,version));
          actions.append(conflictChoice(conflict,heads[i].version,cloud.length===1?'保留云端':`保留${label}`,version,feedback));
        }
        versions.before(differences,actions);
        loaded=true;
        feedback.textContent='';
      }catch(error){
        feedback.textContent=error.message;
        retry.hidden=false;
      }
    }
    function load(){
      if(!row.open || loading || loaded)return;
      loading=true;
      retry.hidden=true;
      feedback.textContent='正在读取云端版本…';
      pendingRead=pendingRead.then(inspect).finally(()=>{loading=false;});
    }
    retry.onclick=load;
    row.addEventListener('toggle',load);
  }
}
function connectDriveText(client){
  driveTextClient=client;
  showDriveConflicts([]);
  $('drive-text-connect').disabled=!!client;
  $('drive-text-sync').disabled=!client;
  $('drive-text-enroll').disabled=!client;
}
async function saveDriveItems(items, removed) {
  const retainedFiles = new Set(items.map(item => item.file));
  const removedFiles = new Set(removed.map(item => item.file).filter(file => file && !retainedFiles.has(file)));
  await batch([{key:'queue',value:items},...Array.from(removedFiles,key=>({key,remove:true}))]);
  queue.items=items;
  for(const item of removed)queue.candidateCache.delete(item.id);
}
async function syncDriveText(signal, background=false){
  const result=await driveTextClient.sync(queue.items,signal);
  signal.throwIfAborted();
  const changed=JSON.stringify(result.items)!==JSON.stringify(queue.items);
  if(changed){
    if(background){
      // Commit the queue atomically before another action can mutate it.
      busyOperation='applying-drive-sync';
      try{await saveDriveItems(result.items,result.removed);}
      finally{busyOperation=null;}
    }else await saveDriveItems(result.items,result.removed);
  }
  showDriveConflicts(result.conflictDetails);
  const moved=result.moved?`已将 ${result.moved} 个文字文件移入同步文件夹。`:'';
  const removed=result.removed.length?`已同步清除 ${result.removed.length} 条记录。`:'';
  showDriveStatus((result.conflicts
    ? `${result.conflicts} 条记录有冲突，已保留各版本。`
    : result.uploaded||result.downloaded
      ? `文字同步完成。上传 ${result.uploaded} 条，下载 ${result.downloaded} 条。`
      : '检查完成，没有新的转写或草稿需要同步。')+moved+removed);
  driveAutoPaused=false;
  driveRetryAt=0;
  driveFailures=0;
  clearDriveNotice();
  return changed;
}
function startBackgroundSync(){
  const controller=new AbortController();
  const signal=AbortSignal.any([controller.signal,AbortSignal.timeout(45_000)]);
  const promise=syncDriveText(signal,true).then(changed=>{
    if(changed)publish();
  }).catch(error=>{
    if(controller.signal.aborted)return;
    if(isTemporaryDriveError(error)){
      driveFailures++;
      driveRetryAt=Date.now()+30_000*2**Math.min(driveFailures-1,3);
      const message='Google Drive 暂时连不上，网页会自动重试。你也可以在「连接与设置」点「立即同步」。';
      showDriveStatus(message);
      if(driveFailures<3)return;
      driveNotice=message;
    }else{
      driveAutoPaused=true;
      if(error.status===401)connectDriveText(null);
      driveNotice=error.message;
      showDriveStatus(driveNotice);
    }
    $('notice').textContent=driveNotice;
  }).finally(()=>{
    backgroundSync=null;
  });
  backgroundSync={controller,promise};
}
const driveOrigin=location.origin==='http://127.0.0.1:8765'||location.origin==='https://grace-planner.github.io';
if(driveOrigin){
  $('drive-text-tools').hidden=false;
  $('open-settings').addEventListener('click',()=>backgroundSync?.controller.abort());
  $('open-settings').addEventListener('click',()=>{
    const script=document.createElement('script');
    script.src='https://accounts.google.com/gsi/client';
    script.onload=()=>{$('drive-text-connect').disabled=false;};
    script.onerror=()=>showDriveStatus('Google 登录未加载，请检查网络后刷新页面。');
    document.head.append(script);
  },{once:true});
  $('drive-text-connect').onclick=()=>runDriveOperation('connecting-drive',45_000,async signal=>{
    let writer=await get('driveTextWriter');
    if(!writer){
      writer=crypto.randomUUID();
      await set('driveTextWriter',writer);
    }
    const client=await makeDriveTextSync(await requestDriveToken(signal),hashFile,fetch,signal,writer);
    signal.throwIfAborted();
    if(driveTextAccount&&client.account!==driveTextAccount)throw Error('请使用此前开启文字同步的 Google 账号');
    await set('driveTextAccount',client.account);
    driveTextAccount=client.account;
    connectDriveText(client);
  }).then(syncWithDrive).catch(error=>showDriveStatus(error.message));
  $('drive-text-sync').onclick=()=>syncWithDrive().catch(error=>showDriveStatus(error.message));
  $('drive-text-cancel').onclick=cancelDriveOperation;
  $('drive-text-enroll').onclick=()=>runDriveOperation('syncing',45_000,async signal=>{
    const count=queue.items.filter(canEnrollDriveText).length;
    if(!count){showDriveStatus('没有可补传的已有转写。');return;}
    if(!confirm(`将此浏览器已有的 ${count} 条通话记录（含转写和草稿）同步到当前连接的 Google Drive？`))return;
    const items=queue.items.map(item=>canEnrollDriveText(item)
      ? {...item,driveText:{account:driveTextClient.account,version:'',baseline:''}}
      : item);
    await set('queue',items);
    queue.items=items;
    await syncDriveText(signal);
  }).catch(error=>showDriveStatus(error.message));

  setInterval(()=>{
    if(driveTextClient&&!driveAutoPaused&&!backgroundSync&&Date.now()>=driveRetryAt&&ready&&!storageError&&!busyOperation&&!queue.running&&!document.querySelector('dialog[open]')){
      startBackgroundSync();
    }
  },30_000);
}
async function importRecordings(files){
  idle();
  if(!files.length)return queue.publicItems();
  await withBusy('importing',async()=>{
    for(const file of files){
      try{
        const meta=parseName(file.name);if(file.size>MAX_FILE)throw Error('单个录音最多支持 512 MB');
        const id=await hashFile(file),key='audio/'+id+path.extname(file.name).toLowerCase(),existing=queue.items.find(i=>i.id===id);
        const estimate=await navigator.storage?.estimate?.();if(estimate?.quota&&estimate.quota-estimate.usage<file.size*1.1)throw Error('浏览器可用存储不足，请先导出备份并清理已归档录音。');
        // Save recording and queue reference atomically, including restoring an omitted backup recording.
        const item=existing?{...existing,file:key}:{id,file:key,filename:file.name,meta,status:'queued',message:'待匹配客户',selectedAnalysis:false,selectedSave:false,selectedItem:false,...(driveTextAccount&&{driveText:{account:driveTextAccount,version:'',baseline:''}})};
        const items=queue.items.filter(i=>i!==existing&&!(i.status==='invalid'&&i.filename===file.name&&!i.trashedAt));items.push(item);items.sort((a,b)=>(a.meta?.epoch||0)-(b.meta?.epoch||0));
        await batch([{key,value:file},{key:'queue',value:items}]);queue.items=items;publish();
      }catch(e){if(storageError)throw e;queue.items.push({id:crypto.randomUUID(),filename:file.name,status:'invalid',message:e.message});await queue.persist();}
    }
    await queue.prepareMatches();
  });
  await storageStatus();return queue.publicItems();
}
const handlers={
  state:async()=>{await initialized;if(!ready)throw Error(lastError||'初始化失败');return {settings,hasAliyunKey:!!keys.audio&&keys.audio===keys.text,items:queue.publicItems(),running:!!busyOperation||queue.running};},
  settings:async raw=>{idle();const next=checkSettings(raw),value=String(raw.aliyunKey||'').trim(),addressChanged=next.audioBase!==settings.audioBase||next.textBase!==settings.textBase;let nextKeys={...keys};if(value)nextKeys={audio:value,text:value};else if(addressChanged)nextKeys={audio:'',text:''};await set('settings',next);settings=next;keys=nextKeys;queue.services=new WebServices(settings,keys);return {settings,hasAliyunKey:!!keys.audio&&keys.audio===keys.text};},
  'check-captioner':async key=>{
    idle();
    return withBusy('analysis',async()=>{
      const cacheKey='call-notes.captioner.check';
      const cache=JSON.parse(sessionStorage.getItem(cacheKey)||'null');
      const checkpoint={cache,save:async state=>{
        if(state?.task&&!state.result)sessionStorage.setItem(cacheKey,JSON.stringify({task:state.task,config:state.config}));
        else sessionStorage.removeItem(cacheKey);
      }};
      const result=await transcribeCaptioner({base:BEIJING,key:key||keys.audio,file:'check.wav',
        readFile:async()=>{const r=await fetch('./captioner-check.wav');if(!r.ok)throw Error('未找到合成录音');return r.blob();},checkpoint});
      return formatTranscript(result.segments);
    });
  },
  'diagnose-aliyun':async()=>{idle();return queue.services.diagnoseAliyun();},
  import:importRecordings,
  'compare-summary':async (id,model)=>{
      idle();
      const item=queue.items.find(i=>i.id===id&&i.draft&&!i.trashedAt&&i.status!=='processing');
      if(!item?.transcript?.trim())throw Error('没有可对比的转写原文');
      if(!keys.text)throw Error('请先在设置中填写百炼密钥');
      if(typeof model!=='string'||!model.trim()||model.length>160)throw Error('请填写有效的总结模型');
      return withBusy('resummarizing',()=>new Services({...settings,textModel:model.trim()},keys).summarize(item.transcript,item.meta));
  },
  resummarize:async id=>{
    if(!keys.text)throw Error('请先在连接与设置中填写本次会话的百炼 Key');
    await withBusy('resummarizing',()=>queue.resummarize(id));
  },
  'resummarize-selected':async (selected,filter)=>{
    if(!keys.text)throw Error('请先在连接与设置中填写本次会话的百炼 Key');
    const view=window.crmView;
    const ids=view.actionIds(view.inbox(queue.items,filter),selected,'resummarize');
    if(!ids.length)throw Error('请勾选有转写原文的录音');
    return withBusy('resummarizing',()=>queue.resummarizeSelected(ids));
  },
  process:async selected=>{
    idle();
    const ids=window.crmView.actionIds(queue.items,selected,'analysis');
    if(!ids.length)throw Error('请勾选要分析的录音；从备份恢复后请先重新导入原始录音');
    if(!keys.audio||!keys.text)throw Error('请先在连接与设置中输入本次会话的转写和总结密钥');
    queue.process(false,ids).catch(showError);publish();return true;
  },
  stop:()=>{if(driveOperation)cancelDriveOperation();else queue.stop=true;return true;},
  commit:async selected=>{idle();const ids=window.crmView.actionIds(queue.items,selected,'save');if(!ids.length)throw Error('请先核对并勾选可保存的草稿');if(!confirm(`将 ${ids.length} 条草稿保存到飞书？\n请勿同时在其他 App 编辑相同客户。写入前会重读日志，但无法消除跨应用同时写入的冲突。`))return false;queue.commitReady(ids).catch(showError);publish();return true;},
  transcript:id=>{const item=queue.items.find(i=>i.id===id);if(!item?.transcript)throw Error('这条记录还没有转写原文');return item.transcript;},
  draft:async id=>{
    const duringAnalysis=queue.running&&queue.operation==='analysis';
    const item=queue.items.find(i=>i.id===id);
    if(!item?.draft)throw Error('草稿不存在');
    if(duringAnalysis&&!window.crmView.canPreviewDraft({...item,analysisPending:!queue.canEditDuringAnalysis(id)})){
      throw Error('这条录音还在处理中，请稍后再编辑');
    }
    let original=null;
    if(item.recordId){
      try{
        const records=await queue.resolve(item);
        if(records.length===1&&(!duringAnalysis||records[0].record_id===item.recordId)){
          item.customer=fieldText(records[0].fields?.['姓名']).trim();
          item.protection=recencyGuard(records[0],item.meta);
          original=recordSnapshot(records[0]);
        }
      }catch(error){
        if(!duringAnalysis)throw error;
      }
    }
    return {draft:item.draft,original,manualSelections:item.manualSelections,
      group:displayedGroupSuggestion(item.draft,item.transcript),
      groupChoice:Object.hasOwn(item,'groupChoice')?item.groupChoice:item.groupApproved||undefined,
      suggestedNextDate:item.nameDecisionMade?'':suggestedFollowUp(item.meta,item.draft,original,item.protection),
      transcript:item.transcript||'',status:item.status,protection:item.protection,customer:item.customer,
      recordId:item.recordId,nameApproved:item.nameApproved,nameDecisionMade:item.nameDecisionMade,duringAnalysis};
  },
  approve:(...args)=>queue.approve(...args),retry:id=>queue.recover(id),select:(...args)=>queue.select(...args),candidates:(...args)=>queue.findCandidates(...args),matches:id=>queue.matchedCandidates(id),bind:(...args)=>queue.bind(...args),'move-items':(...args)=>queue.moveItems(...args),
  'clean-archive-files':async()=>{idle();const n=queue.items.filter(i=>!i.trashedAt&&i.status==='done'&&i.file).length;if(!n||!confirm(`删除浏览器中 ${n} 条已归档录音的副本？\n保留转写、草稿和飞书记录，不会删除原文件夹里的录音。`))return 0;return queue.cleanArchivedFiles();},
  'clear-trash':async()=>{
    const removed=queue.items.filter(item=>item.trashedAt);
    if(!removed.length)return 0;
    const cloudItems=removed.filter(item=>item.driveText&&(item.driveText.version||item.transcript));
    const cloudNote=cloudItems.length?'\n已同步的文字副本会移到 Google Drive 的回收站，其他设备同步后也会清除这些记录。':'';
    if(cloudItems.length&&!driveTextClient)throw Error('请在「连接与设置」中连接 Google Drive，再清空回收站。');
    if(!confirm(`清空回收站中的全部 ${removed.length} 项及浏览器录音副本？此操作在网页内不可撤销。${cloudNote}\n原始文件夹里的录音和飞书记录会保留。`))return 0;
    return runDriveOperation('clearing-trash',45_000,async signal=>{
      if(cloudItems.length)await driveTextClient.clearTrash(cloudItems,signal);
      signal.throwIfAborted();
      const ids=new Set(removed.map(item=>item.id));
      await saveDriveItems(queue.items.filter(item=>!ids.has(item.id)),removed);
      return removed.length;
    });
  },
  test:async()=>{idle();if(!confirm('向现有飞书云函数发送无客户含义的只读查询，检查接口是否正常？'))return '已取消';await queue.services.search('connection-check-no-phone');return '飞书接口返回正常；尚未验证实际客户匹配或写入。';}
};
window.crm={onQueue:fn=>listeners.push(fn),call:async(channel,...args)=>{
  try{
    if(!['state','stop'].includes(channel)){
      if(busyOperation==='applying-drive-sync')await backgroundSync.promise;
      const analysisDraftAction=['draft','approve'].includes(channel)&&!busyOperation&&queue?.running&&queue.operation==='analysis';
      if(analysisDraftAction){
        if(!ready||storageError)throw storageError||Error(lastError||'本地记录暂时无法读取');
      }else idle();
    }
    if(!handlers[channel])throw Error('不支持的操作');
    return {ok:true,data:await handlers[channel](...args)};
  }catch(e){return {ok:false,error:e.message};}
}};

function showError(e){$('notice').textContent=e.message;if(storageError){ready=false;lastError=e.message;}publish();}
async function storageStatus(){const e=await navigator.storage?.estimate?.(),persistent=await navigator.storage?.persisted?.();$('storage-status').textContent=(e?`此网站所在域已用 ${(e.usage/1024/1024).toFixed(1)} MB。`:'')+(persistent?'已获浏览器持久存储保护。':'建议点击“保护本地存储”。')+'清除网站数据仍会删除记录。'+(backupAt?'最近导出：'+new Date(backupAt).toLocaleString('zh-CN'):'请定期导出备份。');}
async function boot(){
  await openDB();const saved=await get('settings');settings=saved?checkSettings(saved):{...defaults};backupAt=await get('backupAt');driveTextAccount=await get('driveTextAccount');
  queue=new Queue('local',new WebServices(settings,keys),publish,{managedFiles:true});await queue.load();ready=true;await storageStatus();
}
let initialized;
if(!navigator.locks){initialized=Promise.reject(Error('当前浏览器缺少安全标签页锁，请使用新版 Chrome 或 Safari。'));}
else initialized=new Promise((resolve,reject)=>{navigator.locks.request('grace-call-notes-owner',{ifAvailable:true},async lock=>{if(!lock){reject(Error('另一个标签页正在使用通话跟进。请关闭那个页面后，再刷新这里。'));return;}try{await boot();resolve();await new Promise(()=>{});}catch(e){reject(e);}}).catch(reject);});
initialized.catch(e=>{lastError=e.message;$('storage-status').textContent=e.message;$('notice').textContent=e.message;});
function storageFeedback(message=''){
  const feedback=$('storage-feedback');
  feedback.textContent=message;
  feedback.hidden=!message;
}
function reportStorageError(error){
  storageFeedback(error.message);
  showError(error);
}
window.addEventListener('beforeunload',e=>{if(!!busyOperation||queue?.running){e.preventDefault();e.returnValue='';}});
$('export-backup').onclick=async()=>{storageFeedback();try{await initialized;if(!!busyOperation||queue?.running)throw Error('请先停止当前批次后导出');const items=structuredClone(queue.items);for(const i of items){delete i.driveText;delete i.file;delete i.audioCache;i.selectedItem=false;i.selectedAnalysis=false;i.selectedSave=false;}const payload={format:'grace-call-notes-backup',version:1,exportedAt:new Date().toISOString(),settings,items};const url=URL.createObjectURL(new Blob([JSON.stringify(payload,null,2)],{type:'application/json'})),a=document.createElement('a');a.href=url;a.download='通话跟进备份-'+new Date().toISOString().slice(0,10)+'.json';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);backupAt=payload.exportedAt;try{await set('backupAt',backupAt);}catch{}await storageStatus();storageFeedback('已发起备份下载，请确认文件已保存。备份含客户信息和转写，请妥善保管；不含录音和密钥。');}catch(e){reportStorageError(e);}};
function validateBackup(raw){
  if(raw?.format!=='grace-call-notes-backup'||raw.version!==1||!Array.isArray(raw.items)||raw.items.length>100000)throw Error('不是支持的通话跟进备份文件');
  const statuses=new Set(['queued','processing','ready','review','writing','done','skipped','ambiguous','awaiting_link','error','invalid','uncertain']),ids=new Set();
  return raw.items.map(row=>{
    if(!row||typeof row!=='object'||typeof row.id!=='string'||row.id.length>100||ids.has(row.id)||typeof row.filename!=='string'||!statuses.has(row.status))throw Error('备份记录格式无效或重复');ids.add(row.id);
    if(row.meta){const meta=parseName(row.filename);if(meta.stamp!==row.meta.stamp||meta.epoch!==row.meta.epoch||meta.phone!==row.meta.phone)throw Error('备份通话时间或号码不一致');}
    if(row.status!=='invalid'&&!row.meta)throw Error('备份缺少通话信息');if(row.draft)validateDraft(row.draft);if(['ready','done','review','awaiting_link','uncertain','writing'].includes(row.status)&&!row.draft)throw Error('备份缺少草稿');
    if(row.recordId!=null&&(typeof row.recordId!=='string'||row.recordId.length>200))throw Error('备份客户标识无效');
    const i=JSON.parse(JSON.stringify(row));delete i.driveText;delete i.file;delete i.audioCache;i.selectedItem=false;i.selectedAnalysis=false;i.selectedSave=false;
    if(i.meta)i.meta=parseName(i.filename);
    if(i.status==='writing'){i.status='uncertain';i.message='备份时写入中断，需在飞书核对后恢复';}if(i.status==='processing'){i.status='error';i.message='备份时处理中断，请重新导入原始录音后重试';}return i;
  });
}
$('import-backup').onclick=async()=>{storageFeedback();try{idle();const [file]=await chooseFile('.json');if(!file)return;if(file.size>100*1024*1024)throw Error('备份文件过大');const incoming=validateBackup(JSON.parse(await file.text()));idle();const existingIds=new Set(queue.items.map(i=>i.id)),fresh=incoming.filter(i=>!existingIds.has(i.id));if(!confirm(`从备份合并 ${fresh.length} 条新记录？\n本地已有的同一录音记录保持原样。备份不含录音和密钥；需要分析时请重新导入原始录音。`))return;const items=[...queue.items,...fresh];await set('queue',items);queue.items=items;publish();await storageStatus();storageFeedback(`已恢复 ${fresh.length} 条记录。相同录音的本地记录未覆盖；分析前请重新导入原始录音。`);}catch(e){reportStorageError(e);}};
$('persist-storage').onclick=async()=>{storageFeedback();try{idle();const ok=await navigator.storage?.persist?.();await storageStatus();storageFeedback(ok?'已开启本地存储保护。':'浏览器尚未授予存储保护。请定期导出备份。');}catch(e){reportStorageError(e);}};
await import('./renderer.js?v=20261215-captioner');
try{await initialized;document.body.inert=false;}catch{}
