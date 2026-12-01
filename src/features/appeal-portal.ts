import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { randomBytes, timingSafeEqual } from "node:crypto";
import type { Client } from "discord.js";
import { config } from "../config.js";
import { changeAppeal, getAppeals, eligibleBan, submitAppeal, notifyReviewers } from "./appeals.js";

export function portalOrigin():string|null{
 const raw=process.env.APPEAL_PORTAL_URL?.trim()||(process.env.RAILWAY_PUBLIC_DOMAIN?"https://"+process.env.RAILWAY_PUBLIC_DOMAIN:"");
 try{const u=new URL(raw);return u.protocol==="https:"&&!u.username&&!u.password&&u.pathname==="/"&&!u.search&&!u.hash?u.origin:null;}catch{return null;}
}
export function activePortalUrl():string|null{return process.env.DISCORD_CLIENT_SECRET?.trim()?portalOrigin():null;}
const token=()=>randomBytes(32).toString("base64url");
const esc=(s:unknown)=>String(s??"").replace(/[&<>"']/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;",'"':"&quot;","'":"&#39;"}[c]!));
type Session={userId:string;username:string;csrf:string;expires:number};
const sessions=new Map<string,Session>();
const states=new Map<string,number>();
const cookie=(req:IncomingMessage,name:string)=>req.headers.cookie?.split(";").map(x=>x.trim()).find(x=>x.startsWith(name+"="))?.slice(name.length+1)??"";
const secureCookie=(name:string,value:string,age:number)=>name+"="+value+"; Path=/; Max-Age="+age+"; HttpOnly; Secure; SameSite=Lax";
function redirect(res:ServerResponse,location:string,cookies?:string[]){if(cookies)res.setHeader("Set-Cookie",cookies);res.writeHead(303,{Location:location});res.end();}
function page(res:ServerResponse,title:string,body:string,status=200){
 // no-referrer can serialize the Origin of browser form POSTs as null.
 // same-origin preserves legitimate form origins without leaking referrers to external sites.
 res.writeHead(status,{"Content-Type":"text/html; charset=utf-8","Cache-Control":"no-store","X-Content-Type-Options":"nosniff","Referrer-Policy":"same-origin","Content-Security-Policy":"default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'","X-Frame-Options":"DENY"});
 res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)} · FERAL Appeals</title><style>
 *{box-sizing:border-box}body{background:#111720;color:#e2e8f0;font:16px/1.6 system-ui,sans-serif;margin:0}main{max-width:760px;margin:auto;padding:48px 24px}header{border-bottom:1px solid #354253;padding-bottom:18px;margin-bottom:32px}small,.muted{color:#a7b6c8}h1{font-size:32px;line-height:1.2}h2{font-size:21px}section{background:#1b2430;border:1px solid #354253;border-radius:12px;padding:24px;margin:20px 0}a{color:#a9caff}button,.button{display:inline-block;background:#9ab3cf;color:#101820;border:0;border-radius:7px;padding:11px 18px;font-weight:700;text-decoration:none;cursor:pointer}textarea{display:block;width:100%;min-height:140px;background:#111720;border:1px solid #50637b;color:inherit;border-radius:8px;padding:12px;font:inherit;margin:8px 0 15px}pre{white-space:pre-wrap;overflow-wrap:anywhere;font:inherit}code{overflow-wrap:anywhere}label{font-weight:600}footer{margin-top:32px;font-size:13px;color:#a7b6c8}
 </style></head><body><main><header><strong>FERAL</strong> <small> / Appeals · Powered by Keystone</small></header><h1>${esc(title)}</h1>${body}<footer>Only your own appeal records are shown. Information you submit is retained for moderation review. Do not include passwords, private addresses, or unnecessary personal information.</footer></main></body></html>`);
}
async function form(req:IncomingMessage){
 if(!req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded"))throw new Error("Invalid form.");
 const chunks:Buffer[]=[];let size=0;
 for await(const chunk of req){const b=Buffer.from(chunk);size+=b.length;if(size>32_768)throw new Error("Form too large.");chunks.push(b);}
 return new URLSearchParams(Buffer.concat(chunks).toString("utf8"));
}
function equal(a:string,b:string){const x=Buffer.from(a),y=Buffer.from(b);return x.length===y.length&&timingSafeEqual(x,y);}
const csrf=(s:Session)=>'<input type="hidden" name="csrf" value="'+esc(s.csrf)+'">';
const statusLabel=(s:string)=>s.replaceAll("-"," ");
const textField='<label for="text">Your explanation or additional information</label><textarea id="text" name="text" required minlength="10" maxlength="4000" placeholder="Explain why your ban should be reconsidered. Include relevant evidence links if available."></textarea>';
export function registerAppealPortal(client:Client):void{
 const origin=portalOrigin(),secret=process.env.DISCORD_CLIENT_SECRET?.trim();
 const port=Number(process.env.PORT||3000);
 if(!Number.isInteger(port)||port<1||port>65535){console.error("[appeals] Invalid HTTP port.");return;}
 const attempts=new Map<string,{count:number;until:number}>();
 setInterval(()=>{const now=Date.now();for(const [k,v] of sessions)if(v.expires<now)sessions.delete(k);for(const [k,v] of states)if(v<now)states.delete(k);for(const [k,v] of attempts)if(v.until<now)attempts.delete(k);},60_000).unref();
 const server=createServer(async(req,res)=>{
  try{
   const url=new URL(req.url??"/","http://localhost"),path=url.pathname,method=req.method;
   if(path==="/healthz"){res.writeHead(200,{"Content-Type":"text/plain"});res.end("ok");return;}
   if(!origin||!secret){page(res,"Appeals portal","<section>Discord sign-in is not configured yet. Please check back after FERAL management enables the portal.</section>",503);return;}
   const sessionId=cookie(req,"keystone_session"),s=sessions.get(sessionId);
   const logged=!!s&&s.expires>Date.now();
   if(path==="/login"&&method==="GET"){
    if(states.size>=5000){page(res,"Try again later","Sign-in capacity reached.",429);return;}
    const state=token();states.set(state,Date.now()+600_000);
    const params=new URLSearchParams({client_id:config.CLIENT_ID,response_type:"code",redirect_uri:origin+"/auth/callback",scope:"identify",state});
    redirect(res,"https://discord.com/oauth2/authorize?"+params,[secureCookie("keystone_state",state,600)]);return;
   }
   if(path==="/auth/callback"&&method==="GET"){
    const state=url.searchParams.get("state")??"",code=url.searchParams.get("code")??"";
    const expiry=states.get(state);
    if(!code||!expiry||expiry<Date.now()||!equal(state,cookie(req,"keystone_state"))){page(res,"Sign-in failed","<a href='/login'>Try signing in again</a>.",400);return;}
    states.delete(state);
    const exchange=await fetch("https://discord.com/api/v10/oauth2/token",{method:"POST",headers:{"Content-Type":"application/x-www-form-urlencoded"},body:new URLSearchParams({client_id:config.CLIENT_ID,client_secret:secret,grant_type:"authorization_code",code,redirect_uri:origin+"/auth/callback"}),signal:AbortSignal.timeout(10_000)});
    if(!exchange.ok)throw new Error("OAuth exchange failed");
    const auth=await exchange.json() as {access_token?:string};
    if(!auth.access_token)throw new Error("Missing access token");
    const identity=await fetch("https://discord.com/api/v10/users/@me",{headers:{Authorization:"Bearer "+auth.access_token},signal:AbortSignal.timeout(10_000)});
    if(!identity.ok)throw new Error("Identity request failed");
    const user=await identity.json() as {id:string;username:string;bot?:boolean};
    if(!/^\d{17,20}$/.test(user.id)||user.bot)throw new Error("Invalid Discord identity");
    if(sessions.size>=5000){page(res,"Try again later","Session capacity reached.",429);return;}
    sessions.delete(sessionId);const sid=token();sessions.set(sid,{userId:user.id,username:user.username,csrf:token(),expires:Date.now()+86_400_000});
    // OAuth access tokens are discarded, never stored in the appeal database.
    redirect(res,"/",[secureCookie("keystone_session",sid,86_400),secureCookie("keystone_state","",0)]);return;
   }
   if(!logged||!s){
    if(path!=="/"||method!=="GET"){redirect(res,"/");return;}
    page(res,"Request reconsideration","<section><p>Sign in with your Discord account to check eligibility, submit an appeal, or review a previous decision. You do not need to be a member of FERAL.</p><a class='button' href='/login'>Sign in with Discord</a></section>");return;
   }
   const guild=client.guilds.cache.get(config.GUILD_ID);
   if(!client.isReady()||!guild){page(res,"Temporarily unavailable","Please try again shortly.",503);return;}
   if(method==="POST"){
    if(req.headers.origin!==origin){page(res,"Request rejected","Invalid origin. <a href='/'>Return to the portal and retry</a>.",403);return;}
    const data=await form(req);
    if(!equal(data.get("csrf")??"",s.csrf)){page(res,"Request rejected","Refresh the page and try again.",403);return;}
    if(path==="/logout"){sessions.delete(sessionId);redirect(res,"/",[secureCookie("keystone_session","",0)]);return;}
    const now=Date.now(),rate=attempts.get(s.userId);
    if(rate&&rate.until>now&&rate.count>=8){page(res,"Slow down","Try again in one minute.",429);return;}
    attempts.set(s.userId,rate&&rate.until>now?{count:rate.count+1,until:rate.until}:{count:1,until:now+60_000});
    const text=(data.get("text")??"").trim();
    if(text.length<10||text.length>4000){page(res,"Invalid submission","Enter between 10 and 4,000 characters. <a href='/'>Return</a>.",400);return;}
    try{
     if(path==="/submit"){await submitAppeal(guild,s.userId,text);redirect(res,"/");return;}
     if(path==="/message"){
      const id=data.get("id")??"";
      await changeAppeal(guild.id,id,a=>{
       if(a.userId!==s.userId||a.status!=="information-requested")throw new Error("This appeal is not awaiting a response.");
       if(a.messages.length>=100)throw new Error("Message limit reached; contact management.");
       a.messages.push({at:Date.now(),from:"applicant",text});a.status="reviewing";
      });
      await notifyReviewers(guild,id);redirect(res,"/");return;
     }
    }catch(error){const msg=error instanceof Error?error.message:"Unable to submit.";const allowed=/^(No active Discord ban|This ban|The current ban|You already|The appeal cooldown|Moderation is in progress|This appeal is not|Message limit)/.test(msg);page(res,"Submission unavailable",esc(allowed?msg:"The request could not be completed. Please try again.")+" <a href='/'>Return</a>.",400);return;}
   }
   if(path!=="/"||method!=="GET"){page(res,"Not found","<a href='/'>Return home</a>",404);return;}
   const data=await getAppeals(guild.id);
   const own=Object.values(data.appeals).filter(a=>a.userId===s.userId).sort((a,b)=>b.createdAt-a.createdAt);
   let eligibility:Awaited<ReturnType<typeof eligibleBan>>|null=null;
   try{eligibility=await eligibleBan(guild,s.userId);}catch{console.error("[appeals] eligibility unavailable");}
   let body="<p>Signed in as <strong>"+esc(s.username)+"</strong>.</p><form method='post' action='/logout'>"+csrf(s)+"<button>Sign out</button></form>";
   if(eligibility?.eligible&&!own.some(a=>a.caseId===eligibility.caseId&&!["accepted","denied"].includes(a.status))){
    body+="<section><h2>Submit an appeal</h2><p>Case: <code>"+esc(eligibility.caseId)+"</code></p><pre>"+esc(eligibility.banReason)+"</pre><form method='post' action='/submit'>"+csrf(s)+textField+"<button>Submit appeal</button></form></section>";
   }else if(!eligibility?.eligible){body+="<section>"+esc(eligibility?.reason??"Eligibility could not be checked right now.")+"</section>";}
   for(const a of own){
    body+="<section><h2>Appeal · "+esc(statusLabel(a.status))+"</h2><p class='muted'>"+esc(a.id)+" · "+esc(new Date(a.createdAt).toISOString().slice(0,10))+"</p><p>Case: <code>"+esc(a.caseId)+"</code></p>";
    for(const msg of a.messages)body+="<p><strong>"+(msg.from==="staff"?"Reviewer":"You")+"</strong></p><pre>"+esc(msg.text)+"</pre>";
    if(a.decision)body+="<h3>Decision</h3><pre>"+esc(a.decision)+"</pre>";
    if(a.status==="information-requested")body+="<form method='post' action='/message'>"+csrf(s)+"<input type='hidden' name='id' value='"+esc(a.id)+"'>"+textField+"<button>Send response</button></form>";
    if(a.status==="accepted"&&data.settings.invite)body+="<a class='button' href='"+esc(data.settings.invite)+"' rel='noreferrer'>Return to FERAL</a>";
    body+="</section>";
   }
   page(res,"Your appeals",body);
  }catch(error){console.error("[appeals] request failed",error instanceof Error?error.name:"unknown");if(!res.headersSent)page(res,"Request unavailable","Please try again. <a href='/'>Return home</a>.",503);else res.end();}
 });
 server.requestTimeout=20_000;server.headersTimeout=10_000;server.maxHeadersCount=50;
 server.on("error",error=>console.error("[appeals] HTTP server error",error));
 server.listen(port,"0.0.0.0",()=>console.log("[appeals] HTTP listening on "+port+"; OAuth "+(origin&&secret?"enabled":"not configured")));
}
