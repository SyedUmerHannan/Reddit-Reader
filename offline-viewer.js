/** Generates a small offline reader shipped inside each backup ZIP. */
export function buildOfflineViewerHtml(username) {
  const safeUsername = JSON.stringify(String(username || 'profile')).replace(/</g, '\\u003c');
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Reddit Reader offline archive</title>
<style>body{font:14px/1.5 system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 16px;color:#222}input{font:inherit;padding:8px;margin:4px 0}article{padding:14px 0;border-bottom:1px solid #ddd}small{display:block;color:#666;margin-top:5px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}#controls{display:flex;gap:8px;flex-wrap:wrap}#q{flex:1;min-width:220px}</style></head>
<body><h1>Reddit Reader offline archive</h1><p id="profile"></p><p>Extract this ZIP, then select both <code>posts.jsonl</code> and <code>comments.jsonl</code> below. No network connection is used.</p>
<div id="controls"><input id="files" type="file" multiple accept=".jsonl,.txt"><input id="q" type="search" placeholder="Filter loaded records"></div><p id="status">No records loaded.</p><main id="results"></main>
<script>
const username=${safeUsername};
document.querySelector('#profile').textContent='Profile: u/'+username;
let rows=[];
const status=document.querySelector('#status'),results=document.querySelector('#results');
function parse(text,kind){return text.split(/\\r?\\n/).filter(Boolean).map((line,index)=>{try{return {...JSON.parse(line),__kind:kind}}catch{throw new Error('Invalid JSONL at line '+(index+1))}})}
function render(){const q=document.querySelector('#q').value.toLowerCase();const shown=rows.filter(r=>JSON.stringify(r).toLowerCase().includes(q)).slice(0,500);results.replaceChildren();for(const r of shown){const article=document.createElement('article');const title=document.createElement('strong');title.textContent=r.__kind==='post'?(r.title||'(untitled post)'):'Comment in r/'+(r.subreddit||'unknown');const meta=document.createElement('small');meta.textContent=r.__kind+' · r/'+(r.subreddit||'unknown')+' · '+(r.created_utc?new Date(Number(r.created_utc)*1000).toLocaleString():'date unavailable');const body=document.createElement('pre');body.textContent=r.__kind==='post'?(r.selftext||r.url||''):(r.body||'');article.append(title,meta,body);results.append(article)}status.textContent=rows.length+' records loaded · showing '+shown.length+(rows.length>500?' (first 500 matching)':'')}
document.querySelector('#files').addEventListener('change',async event=>{try{const loaded=[];for(const file of event.target.files){const name=file.name.toLowerCase();const kind=name.includes('comment')?'comment':name.includes('post')?'post':null;if(kind)loaded.push(...parse(await file.text(),kind))}rows=loaded;render()}catch(error){status.textContent='Could not load JSONL: '+error.message}});
document.querySelector('#q').addEventListener('input',render);
</script></body></html>`;
}
