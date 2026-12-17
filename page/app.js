const $=id=>document.getElementById(id)
let state={accounts:[],models:[],history:[],jobs:[]}, details=null, detailsError='', tab='overview', loginId=null, timer=null
const node=(tag,text,cls)=>{const n=document.createElement(tag);if(text!=null)n.textContent=String(text);if(cls)n.className=cls;return n}
const fmt=v=>v?new Date(v).toLocaleString('zh-CN',{timeZone:'Asia/Shanghai',hour12:false}):'未提供'
function notice(text,error=false){$('notice').hidden=false;$('notice').textContent=text;$('notice').className=error?'error':''}
async function api(path,body){const r=await fetch(new URL(path,location.href),{method:body===undefined?'GET':'POST',headers:{'Content-Type':'application/json','X-Xiaoyi-Token':WORKSPACE_TOKEN},...(body===undefined?{}:{body:JSON.stringify(body)})});const x=await r.json();if(!r.ok){const e=new Error((x.code?`【${x.code}】`:'')+(x.error||'请求未完成'));e.code=x.code;throw e}return x}
async function busy(fn){const buttons=[...document.querySelectorAll('button')];buttons.forEach(b=>b.disabled=true);try{return await fn()}catch(e){notice(e.message,true)}finally{buttons.forEach(b=>b.disabled=false)}}
function empty(title,text){const e=node('div',null,'empty');e.append(node('strong',title),node('p',text));return e}
function badge(text){return node('span',text,'badge')}
function table(headers,rows){const wrap=node('div',null,'table-wrap'),t=node('table'),h=node('tr');headers.forEach(s=>h.append(node('th',s)));const head=node('thead');head.append(h);t.append(head);const b=node('tbody');for(const row of rows){const tr=node('tr');for(const cell of row){const td=node('td');if(cell instanceof Node)td.append(cell);else td.textContent=cell??'—';tr.append(td)}b.append(tr)}t.append(b);wrap.append(t);return wrap}
function selected(){return state.accounts.find(a=>a.id===$('account').value)}
function render(){
 const root=$('content');root.replaceChildren();const account=selected()
 if(tab==='models'){
  root.append(table(['模型','模型 ID','AI 点倍率','输入能力'],state.models.map(m=>[m.name,node('code',m.id),m.rate?`×${m.rate}`:'服务端自动选择',m.attachment?'文字 / 图片':'文字'])));root.append(node('p','倍率来自目录适配配置；实际可用性及消耗以账号和服务端为准。','notes'));return
 }
 if(tab==='history'){
  if(!state.history.length)root.append(empty('还没有操作记录','登录、检查与续期的结果会在此显示；记录仅保留在当前服务进程。'))
  else root.append(table(['时间（北京时间）','操作','账号','结果'],state.history.map(h=>[fmt(h.at),({'login':'保存账号','browser-login':'浏览器登录','daily-check':'每日检查'})[h.action]||h.action,h.account||'—',h.outcome])))
  return
 }
 if(!account){root.append(empty('连接你的第一个小艺Work 账号','点击上方“华为账号登录”，或直接导入本机已登录的客户端。'));if(tab==='activities')root.append(node('p',state.checkin?.message||'每日签到状态待检查','notes'));return}
 if(!details||details.account.id!==account.id){if(detailsError){const e=node('div',null,'empty');e.append(node('strong','账号信息读取失败'),node('p',detailsError),node('p','点击「刷新权益」重试。'));root.append(e)}else root.append(empty('读取账号信息','正在读取会员积分、活动权益和积分流水…'));if(tab==='activities')root.append(node('p',state.checkin?.message||'每日签到状态待检查','notes'));return}
 if(tab==='ledger'){
  if(!details.ledger.length)root.append(empty('暂无可读取的积分流水','服务器未下发流水，或流水接口暂时不可用。'))
  else root.append(table(['时间（服务端）','来源','变动','说明'],details.ledger.map(r=>[r.createTime,r.bizTitle,`${r.change>0?'+':''}${r.change}`,r.bizDescription])))
 }else if(tab==='activities'){
  const list=node('div',null,'tiles'),ci=node('article',null,'tile'),co=details.checkin?.outcome;ci.append(node('h3','每日签到'),badge(co==='active'?'可以领取':co==='unknown'?'状态未知':'暂无已核验活动'),node('p',details.checkin?.message||'每日签到状态待检查'));list.append(ci)
  if(details.benefits===null){const t=node('article',null,'tile');t.append(node('h3','活动权益状态未知'),node('p','查询未成功，点击“刷新权益”重试。'));list.append(t)}
  else if(!details.benefits.length){const t=node('article',null,'tile');t.append(node('h3','当前没有活动权益包'),node('p','会员积分可在总览查看，活动权益以账号实际下发为准。'));list.append(t)}
  else for(const b of details.benefits){const t=node('article',null,'tile');t.append(node('h3',b.name),node('p',b.detail||'服务端未提供明细'),badge(b.status==='expired'?'已到期':'已下发权益'),node('p',`到期：${fmt(b.expires)}`));if(b.remaining!==null)t.append(node('p',`剩余 ${b.remaining} 点`,'value'));list.append(t)}
  root.append(list,node('p','“每日检查”会回读会员积分、权益包和流水，展示当前状态。页面只在服务端提供已核验的领取能力后才会发起领奖。','notes'))
 }else{
  const list=node('div',null,'tiles'),a=node('article',null,'tile');a.append(node('h3',account.name),badge(account.status==='valid'?'登录有效':'需要重新登录'),node('p',`凭据有效期：${fmt(account.expires)}`),node('p',`续期：${account.renewable?'已保存刷新令牌':'需重新授权'}`));list.append(a)
  for(const w of details.usage?.windows||[]){const t=node('article',null,'tile');t.append(node('h3',w.name),node('p',w.display||w.balance,'value'));if(Number.isFinite(w.used)){const p=node('progress');p.max=100;p.value=w.used;t.append(p)}list.append(t)}
  const b=node('article',null,'tile');b.append(node('h3','活动权益包'),node('p',details.benefits===null?'状态未知':`${details.benefits.filter(p=>p.status!=='expired').length} 项有效权益`,'value'),node('p','在“活动与签到”中查看明细和到期时间。'));list.append(b);root.append(list)
 }
 const notes=node('div',null,'notes');if(details.cancelled)notes.append(node('p',details.timed_out?'本次读取超时，权益状态未知，请重试。':'本次读取已取消，权益状态未知。'));if(details.degraded&&!details.cancelled)notes.append(node('p','本次有部分数据没读到，页面标为未知的项目不代表没有。'));if(details.stale)notes.append(node('p','当前显示的是上一次成功读取的结果。'));(details.warnings||[]).forEach(w=>notes.append(node('p',w)));if(notes.childNodes.length)root.append(notes)
 root.append(node('p',`最近检查 ${fmt(details.checkedAt)} · 所有到期时间按北京时间显示`,'notes'))
}
async function loadState(){const old=$('account').value;state=await api('api/state');if(state.version&&$('app-version'))$('app-version').textContent='v'+state.version;$('count').textContent=state.accounts.length;$('models-count').textContent=state.models.length;const vision=$('vision-count');if(vision)vision.replaceChildren(document.createTextNode(String(state.models.filter(m=>m.attachment).length)),Object.assign(document.createElement('em'),{textContent:'个模型'}));const sel=$('account');sel.replaceChildren();if(!state.accounts.length)sel.append(new Option('请先登录',''));else state.accounts.forEach(a=>sel.append(new Option(a.name+(a.status==='expired'?' · 已过期':''),a.id)));if(state.accounts.some(a=>a.id===old))sel.value=old;render()}
async function loadDetails(refresh=false){const a=selected();if(!a)return render();try{details=await api('api/details',{id:a.id,refresh});detailsError=''}catch(e){details=null;detailsError=String(e?.message??e??'账号信息读取失败');throw e}finally{render()}}
async function reload(){await loadState();await loadDetails()}
function stopPoll(){if(timer)clearTimeout(timer);timer=null}
async function poll(){stopPoll();if(!loginId)return;try{await loadState();const j=state.jobs.find(j=>j.id===loginId);if(j&&j.status!=='waiting'){loginId=null;$('login-status').hidden=true;notice(j.status==='done'?'登录已完成，账号已保存到 Magpie。':'登录流程已结束，可重新登录。',j.status!=='done');await reload();return}}catch(e){notice(e.message,true)}if(loginId)timer=setTimeout(poll,1500)}
$('login').onclick=()=>busy(async()=>{const j=await api('api/login',{});loginId=j.id;$('login-instructions').textContent=j.instructions;$('login-link').href=j.url;$('callback-row').hidden=j.method!=='code';$('login-status').hidden=false;notice('登录流程已准备好，请点击“打开华为登录页”完成授权。');void poll()})
$('login-qr').onclick=()=>busy(async()=>{const j=await api('api/login',{mode:'qr'});loginId=j.id;$('login-instructions').textContent=j.instructions;$('login-link').href=j.url;$('callback-row').hidden=j.method!=='code';$('login-status').hidden=false;notice('扫码登录：用手机「控制中心/设置 > 华为账号 > 扫一扫」扫授权页左侧的华为账号二维码（华为云 App 的扫一扫不适用）。若要求绑定手机号，绑定一次后会自动继续。');void poll()})
$('submit-callback').onclick=()=>busy(async()=>{await api('api/login/callback',{id:loginId,value:$('callback-value').value});$('callback-value').value='';await poll()})
$('cancel-login').onclick=()=>busy(async()=>{await api('api/login/cancel',{id:loginId});loginId=null;stopPoll();$('login-status').hidden=true;notice('本次登录已取消。')})
$('import-local').onclick=()=>busy(async()=>{await api('api/import/local',{});notice('本机账号已导入并保存。');await reload()})
$('import-json').onclick=()=>$('import-dialog').showModal()
$('close-import').onclick=()=>{$('json-input').value='';$('import-dialog').close()}
$('json-form').onsubmit=e=>{e.preventDefault();void busy(async()=>{let account;try{account=JSON.parse($('json-input').value)}catch{throw new Error('请检查账号 JSON 格式')}await api('api/import/json',{account});$('json-input').value='';$('import-dialog').close();notice('账号已保存到 Magpie。');await reload()})}
$('refresh-state').onclick=()=>busy(reload)
$('read-account').onclick=()=>busy(async()=>{await loadDetails(true);notice(details?.cancelled?(details.timed_out?'读取超时，请重试。':'读取已取消。'):'权益状态已刷新。',Boolean(details?.cancelled))})
$('renew').onclick=()=>busy(async()=>{if(!selected())throw new Error('请先登录一个账号');const out=await api('api/refresh',{id:selected().id});if(out&&out.error){notice((out.code?`【${out.code}】`:'')+out.error+((out.do_not_retry||out.ambiguous)?'（不要重复点续期）':''),true);return}notice('登录凭据已更新。');await reload()})
$('check').onclick=()=>busy(async()=>{if(!selected())throw new Error('请先登录一个账号');details=await api('api/check',{id:selected().id});detailsError='';await loadState();render();if(details?.cancelled)return notice(details.timed_out?'每日检查超时，签到状态未知，请重试。':'每日检查已取消，签到状态未知。',true);notice(details?.degraded?'每日检查完成，但有部分数据没读到；签到与权益状态见“活动与签到”。':'每日检查已完成；签到与权益状态见“活动与签到”。',Boolean(details?.degraded))})
$('account').onchange=()=>busy(async()=>{details=null;detailsError='';render();await loadDetails()})
document.querySelectorAll('[data-tab]').forEach(b=>b.onclick=()=>{tab=b.dataset.tab;document.querySelectorAll('[data-tab]').forEach(x=>x.setAttribute('aria-selected',String(x===b)));render()})
document.addEventListener('visibilitychange',()=>{if(document.hidden)stopPoll();else if(loginId)void poll()})
addEventListener('pagehide',()=>{try{void fetch(new URL('api/token/release',location.href),{method:'POST',headers:{'Content-Type':'application/json','X-Xiaoyi-Token':WORKSPACE_TOKEN},body:'{}',keepalive:true})}catch{}})
void reload().catch(e=>notice(e.message,true))
