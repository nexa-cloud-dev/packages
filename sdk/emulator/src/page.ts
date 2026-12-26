/** The page in the browser. Everything a user or an app wrote is put in as text, never as HTML. */
export const PAGE = `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Nexa emulator</title>
<style nonce="%NONCE%">
:root{color-scheme:light dark;--line:#8884;--soft:#8882;--accent:#2563eb}
*{box-sizing:border-box}body{font:15px/1.5 system-ui,sans-serif;margin:0 auto;max-width:1100px;padding:16px}
h1{font-size:20px;margin:0}h2{font-size:16px;margin:24px 0 8px}
header{display:flex;flex-wrap:wrap;gap:8px 16px;align-items:center;border-bottom:1px solid var(--line);padding-bottom:12px}
nav{display:flex;flex-wrap:wrap;gap:4px;margin:12px 0}
button,input,textarea,select{font:inherit;padding:6px 10px;border:1px solid var(--line);border-radius:6px;background:transparent;color:inherit}
button{cursor:pointer}button:hover{background:var(--soft)}button[aria-current=true]{background:var(--accent);color:#fff}
textarea{width:100%;min-height:140px;font:13px/1.5 ui-monospace,monospace}
.box{overflow-x:auto;border:1px solid var(--line);border-radius:8px}table{border-collapse:collapse;width:100%}
td,th{text-align:left;padding:7px 10px;border-top:1px solid var(--line);vertical-align:top;overflow-wrap:anywhere;min-width:6.5em}thead th{border-top:0;font-weight:600}
.row{display:flex;flex-wrap:wrap;gap:8px;margin:8px 0;align-items:center}.note{opacity:.75}.bad{color:#dc2626}pre{white-space:pre-wrap;margin:0;font-size:13px}label{display:block;padding:4px 0}
</style></head><body>
<header><h1>Nexa emulator</h1><span id="project" class="note"></span><span class="note">Not the real service. Everything stays on this computer.</span></header>
<nav id="nav"></nav><p id="message" role="status"></p><main id="main"></main>
<p class="note">Not available in the emulator: functions, messages, payments, hosting, AI, organizations.</p>
<script nonce="%NONCE%">
const KEY='%KEY%',TABS=['Users','Documents','Files','Requests','Rules','Settings'];
let tab='Users',collection='',state=null,edit=null;
const $=(id)=>document.getElementById(id);
function el(tag,props,...kids){const e=document.createElement(tag);for(const[k,v]of Object.entries(props||{})){if(k.startsWith('on'))e.addEventListener(k.slice(2),v);else if(k in e)e[k]=v;else e.setAttribute(k,v)}e.append(...kids.filter((x)=>x!=null));return e}
function say(text,bad){$('message').textContent=text;$('message').className=bad?'bad':'note'}
async function call(what,body){const r=await fetch('/emulator/'+what,{method:'POST',headers:{'x-emulator-page':KEY},body:JSON.stringify(body||{})});const b=await r.json();if(!r.ok)throw new Error(b.error.message);return b}
async function act(what,body,done){try{await call(what,body);edit=null;await load();say(done||'Saved')}catch(e){say(e.message,true)}}
async function load(){state=await call('state',{collection});draw()}
function table(heads,rows,none){return rows.length?el('div',{className:'box'},el('table',{},el('thead',{},el('tr',{},...heads.map((h)=>el('th',{},h)))),el('tbody',{},...rows.map((r)=>el('tr',{},...r.map((c)=>el('td',{},c))))))):el('p',{className:'note'},none)}
const button=(text,onclick)=>el('button',{type:'button',onclick},text);
const input=(placeholder,type)=>el('input',{placeholder,type:type||'text','aria-label':placeholder});
const views={
Users(){const email=input('E-mail','email'),password=input('Password (6 or more)'),name=input('Name');
return[el('div',{className:'row'},email,password,name,button('Add user',()=>act('user-add',{email:email.value,password:password.value,displayName:name.value},'Added'))),
table(['User','Sign-in','Claims',''],state.users.map((u)=>[el('span',{},u.displayName,el('br'),u.email,el('br'),el('small',{className:'note'},u.uid)),u.provider+(u.disabled?' (disabled)':''),JSON.stringify(u.customClaims||{}),
el('span',{className:'row'},button('Claims',()=>{const t=prompt('Custom claims as JSON, for example {"role":"editor"}',JSON.stringify(u.customClaims||{}));if(t===null)return;try{act('user-claims',{uid:u.uid,claims:JSON.parse(t)})}catch{say('This is not JSON',true)}}),
button(u.disabled?'Enable':'Disable',()=>act('user-disable',{uid:u.uid,disabled:!u.disabled})),button('Delete',()=>act('user-delete',{uid:u.uid},'Deleted')))]),'No users yet. They appear when somebody signs up in your app.')]},
Documents(){const list=el('select',{'aria-label':'Collection',onchange:(e)=>{collection=e.target.value;edit=null;load()}},el('option',{value:''},'Choose a collection'),...state.collections.map((c)=>el('option',{value:c.name,selected:c.name===collection},c.name+' ('+c.count+')')));
const parts=[el('div',{className:'row'},list,button('New document',()=>{edit={collection,id:'',data:{},isNew:true};draw()}))];
if(edit){const c=input('Collection'),id=input('Document ID'),t=el('textarea',{'aria-label':'Document as JSON',spellcheck:false});c.value=edit.collection;id.value=edit.id;id.readOnly=c.readOnly=!edit.isNew;t.value=JSON.stringify(edit.data,null,2);
parts.push(el('div',{className:'row'},c,id),t,el('div',{className:'row'},button('Save',()=>{let data;try{data=JSON.parse(t.value)}catch{say('This is not JSON',true);return}collection=c.value;act('doc-save',{collection:c.value,id:id.value,data})}),button('Cancel',()=>{edit=null;draw()})))}
parts.push(table(['ID','Data',''],state.documents.map((d)=>[d.id,el('pre',{},JSON.stringify(d.data,null,1)),el('span',{className:'row'},button('Edit',()=>{edit={collection,id:d.id,data:d.data};draw()}),button('Delete',()=>act('doc-delete',{collection,id:d.id},'Deleted')))]),collection?'This collection is empty.':'Choose a collection to see its documents.'));return parts},
Files(){return[table(['File','Type','Size',''],state.files.map((f)=>[f.path,f.contentType,f.size+' bytes',button('Delete',()=>act('file-delete',{id:f.id},'Deleted'))]),'No files yet.')]},
Requests(){return[el('p',{className:'note'},'What your app asked for, the newest first, and what the rules said.'),table(['Time','Request','Answer','Rules'],state.log.map((l)=>[l.at.slice(11,19),el('span',{},l.method+' '+l.path,el('br'),el('small',{className:'note'},l.user||'not signed in')),el('span',{className:l.status>=400?'bad':''},String(l.status)),l.rules]),'No requests yet.')]},
Rules(){return['database','storage'].flatMap((k)=>[el('h2',{},k==='database'?'Database':'Files'),el('pre',{},state.rules[k])])},
Settings(){const names={signUps:'New accounts',guests:'Guests',phone:'Phone (the code is shown in the terminal)',deleteOwnAccount:'People can delete their account'};
const file=el('input',{type:'file',accept:'.json','aria-label':'Start data',onchange:async()=>{try{await act('import',{data:JSON.parse(await file.files[0].text())},'Loaded')}catch{say('This is not a file with start data',true)}}});
return[el('h2',{},'Sign-in'),el('p',{className:'note'},'As in the console. A new project begins with the same switches.'),...Object.entries(names).map(([k,t])=>el('label',{},el('input',{type:'checkbox',checked:state.settings[k],onchange:(e)=>act('settings',{settings:{[k]:e.target.checked}})}),' '+t)),
el('h2',{},'Start data'),el('div',{className:'row'},button('Save everything to a file',async()=>{const{data}=await call('export');const a=el('a',{download:'nexa-start-data.json',href:URL.createObjectURL(new Blob([JSON.stringify(data,null,1)]))});a.click()}),el('label',{},'Load a file: ',file)),
el('h2',{},'Delete'),button('Delete everything',()=>{if(confirm('Delete all users, documents and files of the emulator?'))act('clear',{},'Everything is deleted')})]}};
function draw(){$('project').textContent='Project '+state.project;$('nav').replaceChildren(...TABS.map((t)=>el('button',{type:'button','aria-current':String(t===tab),onclick:()=>{tab=t;edit=null;say('');load()}},t)));$('main').replaceChildren(...views[tab]())}
load().catch((e)=>say(e.message,true));
setInterval(()=>{if(!edit&&tab!=='Settings'&&!document.activeElement.matches('input,textarea,select'))load().catch(()=>say('The emulator has ended.',true))},2000);
</script></body></html>`;
