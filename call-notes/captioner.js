export const CAPTIONER_MODEL = 'qwen-audio-3.1-captioner';
export const FLASH_MODEL = 'qwen-audio-3.1-asr-flash';
export const BEIJING='https://ws-plhb4xwi894sfz3a.cn-beijing.maas.aliyuncs.com/api/v1';

export function captionerBase(value) {
  let url;
  try { url = new URL(value); } catch {}
  if (url?.protocol !== 'https:' ||
      !/^[a-z0-9-]+\.cn-beijing\.maas\.aliyuncs\.com$/.test(url.hostname) ||
      url.port || url.username || url.password || url.search || url.hash ||
      !['/api/v1', '/api/v1/'].includes(url.pathname)) {
    throw Error('请填写百炼北京业务空间地址，格式为 https://业务空间ID.cn-beijing.maas.aliyuncs.com/api/v1');
  }
  return url.origin + '/api/v1';
}

export const captionerConfig = base => CAPTIONER_MODEL + '|' + captionerBase(base);

function annotation(value) {
  if (value && typeof value === 'object') return value;
  try { return JSON.parse(value); } catch { return null; }
}

function milliseconds(value) {
  if (Number.isFinite(value)) return value;
  const match = /^(\d+):(\d{2}(?:\.\d+)?)$/.exec(value || '');
  return match ? Math.round((Number(match[1]) * 60 + Number(match[2])) * 1000) : null;
}

function speechText(value) {
  return typeof value === 'string' ? value
    .replace(/\[(?:说话人|语气|音效|背景声)[^\]]*\]/gu, '')
    .replace(/【(?:说话人|语气|音效|背景声)[^】]*】/gu, '').trim() : '';
}

export function parseCaptioner(result) {
  const segments = [];
  const channels = Array.isArray(result?.transcripts) ? result.transcripts : [];
  for (const channel of channels) {
    const fromSpeech = (entry, offset = 0, fallbackSpeaker = null) => ({
      begin: milliseconds(entry?.start) == null ? null : offset + milliseconds(entry.start),
      end: milliseconds(entry?.end) == null ? null : offset + milliseconds(entry.end),
      speaker: entry?.para?.speaker_index?.[0] ?? fallbackSpeaker, text: speechText(entry?.text)
    });
    const fromSentence = entry => ({
      begin: milliseconds(entry?.begin_time), end: milliseconds(entry?.end_time),
      speaker: entry?.speaker_id, text: speechText(entry?.text)
    });
    const speech = annotation(channel?.text)?.speech_segments;
    const sentences = Array.isArray(channel?.sentences) ? channel.sentences : [];
    if (Array.isArray(speech)&&speech.length) segments.push(...speech.map(entry => fromSpeech(entry)));
    else for (const sentence of sentences) {
      const markup = annotation(sentence?.text);
      if (Array.isArray(markup?.speech_segments)) {
        const offset = milliseconds(sentence.begin_time) ?? 0;
        segments.push(...markup.speech_segments.map(entry => fromSpeech(entry, offset, sentence.speaker_id)));
      } else if (!markup) segments.push(fromSentence(sentence));
    }
  }
  const clean = segments.filter(segment => segment.text)
    .sort((a, b) => (a.begin ?? 0) - (b.begin ?? 0));
  if (!clean.length) throw Error('Captioner 未识别出可用的对话文字');
  const transcript = clean.map(({speaker, text}) =>
    speaker == null || speaker === '' ? text : `说话人 ${speaker}：${text}`).join('\n');
  const usage = Object.fromEntries(['input_tokens', 'output_tokens'].flatMap(key =>
    Number.isFinite(result.usage?.[key]) ? [[key, result.usage[key]]] : []));
  return {transcript, segments: clean, usage};
}

function speakerLabels() {
  const ids = new Map();
  let current = '';
  return (speaker, text, time = '') => {
    const match = String(speaker ?? '').match(/^第(\d+)段-(.+)$/);
    const part = match?.[1] || '';
    const id = match?.[2] ?? String(speaker ?? '');
    let heading = '';
    if (part && part !== current) {
      heading = (current ? '\n' : '') + '第 ' + part + ' 段（说话人重新编号）\n';
      current = part;
      ids.clear();
    }
    if (id && !ids.has(id)) ids.set(id, ids.size + 1);
    return heading + time + (id ? '说话人 ' + ids.get(id) + '：' : '') + text;
  };
}


export function formatTranscript(segments){
  const label=speakerLabels();
  return segments.map(s=>label(s.speaker,s.text)).join('\n');
}
async function transcribeSingle({
  base, file, readFile, key, checkpoint, fetcher = fetch,
  wait = ms => new Promise(resolve => setTimeout(resolve, ms)), maxPolls = 180
}) {
  if (!key) throw Error('请先在设置中填入百炼 API Key');
  const config = captionerConfig(base);
  let state = checkpoint.cache?.config === config ? checkpoint.cache : {config};
  if (state.result) return state.result;

  const auth={Authorization:'Bearer '+key};
  const oss=url=>/^https:\/\/[a-z0-9-]+\.oss(?:-[a-z0-9-]+)?\.aliyuncs\.com\//.test(url);
  async function request(action,data={}){
    const headers=action==='result'?{}:{...auth};
    const options={headers,credentials:'omit',redirect:'error',referrerPolicy:'no-referrer',signal:AbortSignal.timeout(30000)};
    let url;
    if(action==='result'){
      if(!oss(data.url))throw Error('百炼返回的转写下载地址无效');
      url=data.url;
    }else if(action==='policy'){
      url=base+'/uploads?action=getPolicy&model='+CAPTIONER_MODEL;
    }else if(action==='submit'){
      url=base+'/services/audio/asr/transcription';
      Object.assign(headers,{'Content-Type':'application/json','X-DashScope-Async':'enable','X-DashScope-OssResourceResolve':'enable'});
      options.method='POST';
      options.body=JSON.stringify({model:CAPTIONER_MODEL,input:{file_url:data.link}});
    }else url='https://dashscope.aliyuncs.com/api/v1/tasks/'+encodeURIComponent(data.task);
    const stage={policy:'获取上传凭证',submit:'提交任务',query:'查询任务',result:'下载转写结果'}[action];
    const response=await fetcher(url,options).catch(()=>{throw Error('Captioner '+stage+'未收到响应，请检查网络或跨域限制');});
    if(!response.ok){
      if((action==='query'&&response.status===404)||(action==='result'&&[403,404,410].includes(response.status)))await checkpoint.save?.(null);
      const body=await response.json().catch(()=>({}));
      throw Error('Captioner '+stage+'失败，HTTP '+response.status+' '+String(body.code||'').slice(0,70));
    }
    const body=await response.json();
    if(body.output)body.output.detail=String(body.output.code||body.code||'').slice(0,100);
    return body;
  }
  if(!state.task){
    checkpoint.progress?.('正在上传录音至百炼临时空间');
    const audio=await readFile(file);
    if(!audio?.size)throw Error('未找到本机录音');
    const {data:p}=await request('policy');
    if(!p||!oss(p.upload_host+'/')||!p.upload_dir)throw Error('百炼未返回有效的临时上传地址');
    const ext=file.split('.').pop().toLowerCase();
    const name=crypto.randomUUID()+'.'+(/^[a-z0-9]{1,8}$/.test(ext)?ext:'wav');
    const path=p.upload_dir.replace(/\/$/,'')+'/'+name;
    const form=new FormData();
    for(const [k,v] of Object.entries({OSSAccessKeyId:p.oss_access_key_id,Signature:p.signature,policy:p.policy,
      'x-oss-object-acl':p.x_oss_object_acl,'x-oss-forbid-overwrite':p.x_oss_forbid_overwrite,key:path,success_action_status:'200'}))form.append(k,v);
    form.append('file',audio,name);
    // OSS form POST may be opaque. Only a successful transcription confirms the upload.
    const upload=await fetcher(p.upload_host,{method:'POST',mode:'no-cors',credentials:'omit',referrerPolicy:'no-referrer',
      body:form,signal:AbortSignal.timeout(240000)}).catch(()=>{throw Error('百炼临时上传中断');});
    if(!upload.ok&&upload.type!=='opaque')throw Error('百炼临时上传失败');
    const link='oss://'+path;
    checkpoint.progress?.('正在提交 Captioner 转写');
    const data = await request('submit', {link});
    if (typeof data.output?.task_id !== 'string' || !data.output.task_id) {
      throw Error('百炼未返回 Captioner 任务 ID，请在百炼确认请求结果后再重试');
    }
    state = {config, task: data.output.task_id};
    await checkpoint.save?.(state);
  }
  checkpoint.progress?.('等待 Captioner 转写');
  const started = Date.now();
  for (let attempt = 0; attempt < maxPolls; attempt++) {
    if (attempt) await wait(5000);
    const {output} = await request('query', {task: state.task});
    if (['PENDING', 'RUNNING'].includes(output?.task_status)) {
      const seconds = Math.floor((Date.now()-started)/1000);
      const phase = output.task_status === 'PENDING' ? '百炼排队中' : 'Captioner 转写中';
      checkpoint.progress?.(phase+' · 本次已等待 '+seconds+' 秒');
      continue;
    }
    if (['FAILED', 'CANCELED', 'UNKNOWN'].includes(output?.task_status) ||
        output?.task_status === 'SUCCEEDED' && output.subtask_status === 'FAILED') {
      await checkpoint.save?.(null);
      const status = output.subtask_status || output.task_status;
      throw Error(`Captioner 任务 ${status} · ${output.detail || '百炼未提供详细原因'} · 任务 ID ${state.task}`);
    }
    if (output?.task_status !== 'SUCCEEDED' || !output.transcription_url) {
      throw Error('Captioner 尚未返回结果链接，已有任务将保留。');
    }
    const result = parseCaptioner(await request('result', {url: output.transcription_url}));
    await checkpoint.save?.({...state, result});
    checkpoint.segmentProgress?.(1);
    return result;
  }
  throw Object.assign(Error('百炼尚未完成，已暂停查询。保持 Captioner 设置，点「分析录音」继续查询原任务。'), {captionerPending:true});
}

// Browser PCM is mono 16 kHz, signed 16-bit. Keep short recordings unchanged.
export async function transcribeCaptioner(options) {
  const {checkpoint: cp, normalizedPCM, wave, file, base} = options;
  const config = captionerConfig(base);
  const cache = cp.cache?.config === config ? cp.cache : {};
  if (!normalizedPCM || cache.result || (cache.task && !cache.parts)) return transcribeSingle(options);
  cp.progress?.('正在检查录音时长');
  const pcm = await normalizedPCM(file);
  const rate = 32000;
  if (pcm.length <= 600 * rate && !cache.parts) return transcribeSingle(options);
  const count = Math.ceil(pcm.length / (570 * rate));
  const size = 2 * Math.ceil(pcm.length / (2 * count));
  const parts = cache.size === size && cache.length === pcm.length ? [...cache.parts] : [];
  for (let i = 0; i < count; i++) {
    if (parts[i]?.result) continue;
    const label = '第 ' + (i+1) + '/' + count + ' 段 · ';
    try {
      await transcribeSingle({...options, file:'part.wav',
        readFile:async()=>new Blob([wave(pcm.subarray(i*size,(i+1)*size))],{type:'audio/wav'}),
        checkpoint:{
          cache:parts[i],
          progress:msg=>cp.progress?.(label+msg),
          segmentProgress:()=>cp.segmentProgress?.((i+1)/count),
          save:async state=>{
            parts[i]=state;
            await cp.save?.({config,parts:[...parts],size,length:pcm.length,task:state?.result?null:state?.task});
          }
        }});
    } catch(error) {throw Object.assign(Error(label+error.message,{cause:error}),{captionerPending:error.captionerPending});}
  }
  const segments=[], usage={};
  for(const [i,{result}] of parts.entries()){
    for(const s of result.segments){
      const shift = t=>t==null?null:t+i*size*1000/rate;
      segments.push({...s,begin:shift(s.begin),end:shift(s.end),
        speaker:s.speaker==null||s.speaker===''?null:'第'+(i+1)+'段-'+s.speaker});
    }
    for(const [k,v] of Object.entries(result.usage)) usage[k]=(usage[k]||0)+v;
  }
  const transcript=segments.map(s=>s.speaker==null?s.text:'说话人 '+s.speaker+'：'+s.text).join('\n');
  const result={segments,usage,transcript};
  await cp.save?.({config,result});
  return result;
}
