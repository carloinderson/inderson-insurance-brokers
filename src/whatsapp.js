import { logMessage } from './db.js';

const token=()=>String(process.env.WHATSAPP_TOKEN||'').trim();
const phoneId=()=>String(process.env.WHATSAPP_PHONE_NUMBER_ID||'').trim();
export const configured=()=>Boolean(token()&&phoneId());
export function normalizePhone(value){const d=String(value||'').replace(/\D/g,'');if(!d)return '';return d.startsWith('597')?d:(d.length===7?`597${d}`:d)}
export async function sendTemplate({applicationId,to,template,parameters=[]}){
  to=normalizePhone(to);if(!configured()||!to)return {skipped:true};
  try{const r=await fetch(`https://graph.facebook.com/v22.0/${phoneId()}/messages`,{method:'POST',headers:{Authorization:`Bearer ${token()}`,'Content-Type':'application/json'},body:JSON.stringify({messaging_product:'whatsapp',to,type:'template',template:{name:template,language:{code:process.env.WHATSAPP_LANGUAGE||'nl'},components:[{type:'body',parameters:parameters.map(text=>({type:'text',text:String(text)}))}]}}),signal:AbortSignal.timeout(20000)});
    const j=await r.json().catch(()=>({}));if(!r.ok)throw new Error(j?.error?.message||`WhatsApp ${r.status}`);const id=j.messages?.[0]?.id||null;
    await logMessage({applicationId,channel:'whatsapp',recipient:to,template,providerId:id,status:'verzonden'});return {id};
  }catch(e){await logMessage({applicationId,channel:'whatsapp',recipient:to,template,status:'mislukt',error:e.message});throw e}
}
