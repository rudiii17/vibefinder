// VibeFinder: silnik oparty na radiu YouTube Music (bez Last.fm)
const VERSION="4.8";
const norm=v=>String(v||"").toLowerCase().replace(/ł/g,"l").normalize("NFD").replace(/[\u0300-\u036f]/g,"").replace(/[^\p{L}\p{N}]+/gu," ").trim();
const array=v=>Array.isArray(v)?v:v?[v]:[];
const number=v=>Math.max(0,Math.min(2147483647,Math.round(Number(v)||0)));
async function getJSON(url,options={},timeout=6000){
const controller=new AbortController();
const timer=setTimeout(()=>controller.abort(),Math.max(1,timeout));
try{
const response=await fetch(url,{
...options,signal:controller.signal});
const data=await response.json().catch(()=>null);
if(!response.ok){
const error=new Error(data?.error?.message||data?.message||`HTTP ${response.status}`);
error.status=response.status;
throw error;
}
if(data===null){
throw Error("Nieprawidłowy JSON");
}
return data;
}finally{
clearTimeout(timer);
}
}
function supabaseConfig(){
return{
url:String(process.env.SUPABASE_URL||"").replace(/\/+$/,""),key:process.env.SUPABASE_PUBLISHABLE_KEY||process.env.SUPABASE_ANON_KEY||process.env.SUPABASE_KEY||""};
}
async function loadMemory(req,analytics){
const authorization=req.headers.authorization||"";
if(!authorization.startsWith("Bearer ")){
return[];
}
const config=supabaseConfig();
if(!config.url||!config.key){
throw Error("Brak konfiguracji Supabase");
}
const headers={
apikey:config.key,Authorization:authorization};
const user=await getJSON(config.url+"/auth/v1/user",{headers},4000);
if(!user.id)return[];
analytics.authenticated=true;
const params=new URLSearchParams({
select:"artist,track_name,reaction,search_context,search_mode,created_at",user_id:"eq."+user.id,order:"created_at.desc",limit:"300"});
return array(await getJSON(config.url+"/rest/v1/track_feedback?"+params,{headers},4500));
}
async function recordSearch(analytics,stats,started,success,errorCode=null){
try{
const config=supabaseConfig();
const secret=process.env.SUPABASE_SERVICE_ROLE_KEY;
if(!config.url||!secret){
console.warn("Taster Analytics: missing configuration");
return;
}
const number=v=>Math.max(0,Math.min(2147483647,Math.round(Number(v)||0)));
const record={
app_version:"4.8.2",
search_mode:analytics.mode,
search_type:["track","artist","top_artist","vibe","playlist"].includes(analytics.type)?analytics.type:null,
engine:["lastfm","lastfm+groq-interpreter"].includes(analytics.engine)?analytics.engine:null,
success,
duration_ms:number(Date.now()-started),
candidates_count:number(analytics.candidates),
results_count:number(analytics.results),
verified_count:number(analytics.verified),
groq_calls:number(stats.groqCalls),
groq_tokens:number(stats.groqTotalTokens),
lastfm_errors:number(stats.lastfmErrors),
catalog_errors:number(stats.catalogErrors),
personalization_applied:analytics.personalized===true,
authenticated:analytics.authenticated===true,
error_code:errorCode
};
const controller=new AbortController();
const timer=setTimeout(()=>controller.abort(),1500);
try{
const response=await fetch(config.url+"/rest/v1/search_analytics",{
method:"POST",
headers:{
apikey:secret,
Authorization:"Bearer "+secret,
"Content-Type":"application/json",
Prefer:"return=minimal"
},
body:JSON.stringify(record),
signal:controller.signal
});
console.log("Taster Analytics: HTTP "+response.status);
}finally{
clearTimeout(timer);
}
}catch{
console.warn("Taster Analytics: insert failed");
}
}

async function yt(path,body){
  return getJSON("https://music.youtube.com/youtubei/v1/"+path+"?prettyPrint=false",{method:"POST",
    headers:{"Content-Type":"application/json",Origin:"https://music.youtube.com"},
    body:JSON.stringify({context:{client:{clientName:"WEB_REMIX",clientVersion:"1.20261201.01.00",hl:"pl",gl:"PL"}},...body})},8000);
}
function find(o,name,out=[]){
  if(o&&typeof o==="object")for(const[k,v]of Object.entries(o)){if(k===name)out.push(v);else find(v,name,out);}
  return out;
}
// Porządkuje tytuły teledysków: "Fone - Lazy (Official Music Video)" -> Fone / Lazy
function clean(t){
  let name=t.name.replace(/\s*[([][^)\]]*(official|oficjaln|video|audio|visualizer|teledysk|prod\.)[^)\]]*[)\]]/gi,"")
    .replace(/\s*\|[^|]*(official|m\/v|video|audio)[^|]*$/i,"").trim();
  let artist=t.artist;
  const m=name.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  if(m&&(norm(artist).startsWith(norm(m[1]))||norm(m[1]).startsWith(norm(artist)))){artist=m[1];name=m[2];}
  return{...t,artist,name:name||t.name};
}
async function radio(id){
  const data=await yt("next",{videoId:id,playlistId:"RDAMVM"+id,isAudioOnly:true});
  return find(data,"playlistPanelVideoRenderer").map(t=>({id:t.videoId,name:t.title?.runs?.[0]?.text,
    artist:t.longBylineText?.runs?.[0]?.text})).filter(t=>t.id&&t.name&&t.artist).map(clean);
}
// Utwór startowy musi pasować do zapytania, inaczej radio idzie w zupełnie inną stronę
async function seedId(q){
  const words=norm(q).split(" ");
  // najpierw filtr "tylko utwory", potem zwykłe wyszukiwanie
  for(const params of ["EgWKAQIIAWoMEA4QChADEAQQCRAF",undefined]){
    const data=await yt("search",{query:q,params});
    let best=null,bestScore=0;
    for(const item of find(data,"musicResponsiveListItemRenderer")){
      const id=item.playlistItemData?.videoId||find(item,"watchEndpoint")[0]?.videoId;
      if(!id)continue;
      const text=" "+norm(find(item.flexColumns,"runs").flat().map(r=>r.text).join(" "))+" ";
      const score=words.filter(w=>text.includes(" "+w+" ")).length/words.length;
      if(score>bestScore){best=id;bestScore=score;}
    }
    if(bestScore>=0.6)return best;
  }
}
// Opisy typu "smutne na noc": Groq podaje piosenki startowe
async function seedQueries(query){
  const apiKey=process.env.GROQ_API_KEY;
  // "wykonawca - tytuł" to nigdy nie jest opis klimatu
  if(!apiKey||/\s[-–—]\s/.test(query))return[query];
  try{
    const data=await getJSON("https://api.groq.com/openai/v1/chat/completions",{method:"POST",
      headers:{Authorization:"Bearer "+apiKey,"Content-Type":"application/json"},
      body:JSON.stringify({model:process.env.GROQ_MODEL||"openai/gpt-oss-120b",temperature:0,response_format:{type:"json_object"},
        messages:[{role:"system",content:'Return JSON {"description":boolean,"seeds":[]}. description=true only if the text describes a mood, genre or situation and is NOT an artist or song name (unknown words are artist names). If true, seeds = 3 real songs "artist title" that fit.'},
          {role:"user",content:query}]})},6000);
    const parsed=JSON.parse(data.choices[0].message.content);
    if(parsed.description===true&&parsed.seeds?.length)return parsed.seeds.slice(0,3).map(String);
  }catch{}
  return[query];
}
// Popularność wykonawcy: liczba fanów na Deezerze (brak profilu = niszowy)
async function fans(artist){
  const name=artist.split(/,| i | & /)[0].trim();
  try{
    const data=await getJSON("https://api.deezer.com/search/artist?limit=5&q="+encodeURIComponent(name),{},3500);
    return Math.max(0,...array(data.data).filter(a=>norm(a.name)===norm(name)).map(a=>a.nb_fan||0));
  }catch{return null;}
}
module.exports=async function handler(req,res){
  const started=Date.now();
  res.setHeader("Cache-Control","no-store");
  const query=String(req.query?.q||"").trim().slice(0,300);
  const mode=["deep","underground","mixed"].includes(req.query?.mode)?req.query.mode:"mixed";
  const fail=(code,error)=>res.status(code).json({status:"error",version:VERSION,error});
  if(req.method!=="GET")return fail(405,"Method not allowed");
  if(!query)return fail(400,"Brak zapytania");
  const analytics={mode,authenticated:false,valid:true,type:"track"};
  const stats={};
  try{
    const memoryPromise=loadMemory(req,analytics).catch(()=>[]);
    const queries=await seedQueries(query);
    if(queries[0]!==query)analytics.type="vibe";
    const ids=(await Promise.all(queries.map(q=>seedId(q).catch(()=>null)))).filter(Boolean);
    if(!ids.length)return fail(404,"Nie znaleziono takiego utworu ani wykonawcy.");
    const lists=await Promise.all(ids.map(id=>radio(id).catch(()=>[])));
    // Kilka radiów: utwory powtarzające się blisko początku są najbardziej podobne
    const first=lists.flatMap(l=>l.slice(1));
    const own=norm(lists[0]?.[0]?.artist);
    const hops=[...first.filter(t=>norm(t.artist)===own).slice(0,2),
      ...first.filter(t=>norm(t.artist)!==own).slice(0,mode==="mixed"?2:5)];
    const extra=await Promise.all(hops.map(t=>radio(t.id).catch(()=>[])));
    const points=new Map();
    [...lists,...extra].forEach((list,n)=>list.forEach((t,i)=>{
      const k=norm(t.artist+" "+t.name),old=points.get(k)||{t,score:0};
      old.score+=(n<lists.length?2:1)/(1+i/10);
      points.set(k,old);
    }));
    let pool=[...points.values()].sort((a,b)=>b.score-a.score).map(x=>x.t);
    const excluded=new Set(String(req.query?.exclude||"").split("|").map(norm).filter(Boolean));
    const reactions=new Map();
    for(const row of await memoryPromise){
      if(norm(row.search_context)!==norm(query))continue;
      const k=norm(row.artist+" "+row.track_name);
      if(!reactions.has(k))reactions.set(k,row.reaction);
    }
    const seen=new Set();
    pool=pool.filter(t=>{
      const k=norm(t.artist+" "+t.name),full=" "+norm(t.artist)+" ";
      if(seen.has(k)||ids.includes(t.id)||norm(query)===k||norm(query)===norm(t.name))return false;
      seen.add(k);
      if([...excluded].some(a=>full.includes(" "+a+" ")))return false;
      return !reactions.has(k)||reactions.get(k)==="match";
    });
    if(mode!=="mixed"){
      const limit=mode==="underground"?3000:50000;
      const artists=[...new Set(pool.map(t=>t.artist))].slice(0,45);
      const counts=new Map(await Promise.all(artists.map(async a=>[a,await fans(a)])));
      pool=pool.filter(t=>counts.has(t.artist)&&counts.get(t.artist)!==null&&counts.get(t.artist)<=limit);
    }
    const liked=t=>reactions.get(norm(t.artist+" "+t.name))==="match"?1:0;
    pool.sort((a,b)=>liked(b)-liked(a));
    const used=new Map(),tracks=[];
    for(const t of pool){
      const a=norm(t.artist),n=used.get(a)||0;
      if(n>=2)continue;
      used.set(a,n+1);
      const score=Math.max(50,97-tracks.length*2);
      tracks.push({artist:t.artist,name:t.name,score,aiFit:score,musicalScore:score,source:"youtube_music",origin:"radio",
        verified:true,releaseVerified:true,catalogs:[],catalogLinks:{apple:null,deezer:null}});
      if(tracks.length===60)break;
    }
    Object.assign(analytics,{results:tracks.length,candidates:seen.size,verified:tracks.length,personalized:reactions.size>0});
    await recordSearch(analytics,stats,started,true).catch(()=>{});
    return res.status(200).json({status:"ok",version:VERSION,engine:"ytmusic",type:analytics.type,tracks,
      diagnostics:{totalCandidates:seen.size,personalizationApplied:reactions.size>0}});
  }catch(e){
    console.error(e);
    await recordSearch(analytics,stats,started,false,"ENGINE_ERROR").catch(()=>{});
    return fail(502,"Błąd wyszukiwania: "+e.message);
  }
};
