/*!
 * everloop-connector.js — the package's ONLY way to talk to EverLoop.
 * v2.0.0 · schema v1 · zero dependencies · framework-agnostic.
 *
 * MODEL (LOCKED — see contract/connector.d.ts + 00-ARCHITECTURE-LOCK.md):
 *   The PACKAGE decides game rules + coin AMOUNTS; EverLoop STORES + GUARDS.
 *   There is NO EverLoop-decided score / achievement / reward amount. `earn` supplies
 *   the amount; EverLoop applies kill-switch -> daily cap -> idempotency -> tag ->
 *   wallet/ledger and returns the authoritative confirmation.
 *
 * HOW IT WORKS (transport reused verbatim from v1):
 *   The package runs inside a sandboxed, null-origin iframe on play.<everloop-domain>.
 *   It has NO network (CSP connect-src 'none'), NO cookies, NO storage. Its one and
 *   only channel is a single MessagePort that the EverLoop host page transfers in once
 *   at startup (everloop:init). This library owns that port; the package never sees it.
 *
 *   The package only ever talks to window.EverLoop (EverLoopConnector):
 *     reads  : getContext(), getWallet(subject), getInventory(subject), getState(slot)
 *     writes : setState(slot, blob), earn({subject,amount,source,event_id}),
 *              purchase({subject,item_key,price,event_id}), logEvent({type,...,event_id})
 *     status : onReady(cb), isReady(), isPreview()
 *
 *   Each call mints a crypto.randomUUID() event_id (the correlation id and, for writes,
 *   the server idempotency key), posts the matching everloop:<type> message over the
 *   port, and resolves on the everloop:confirm echoing that event_id. The host NEVER
 *   synthesises a verdict — it relays the server's decision. `status:"rejected"` rejects
 *   the promise; `status:"pending"` is surfaced (offline retry) and the promise waits.
 *
 * HANDSHAKE: everloop:init (+ transferred port) -> everloop:ready -> everloop:context
 *   (initial context + wallet snapshot) -> then request/confirm pairs keyed by event_id.
 *
 * PREVIEW MODE: opened outside EverLoop (no host within ~1.5s) or with ?everloop_preview=,
 *   the connector simulates confirms locally so the Edu team can build/test every state.
 *   Nothing is ever paid. earn mirrors the coins-OFF pilot (credited:0, suppressed:true);
 *   purchase debits a fake in-memory balance; set/get-state round-trips in memory; reads
 *   are served from window.EVERLOOP_PREVIEW.
 */(function(a){"use strict";var x=1,O="2.0.0",R=3e4,M=1500,d=null,k=null,v=!1,_=!1,f={},m=[],j=[],p=null,c=null,b={},w={},i=null;function s(){return a.crypto&&typeof a.crypto.randomUUID=="function"?a.crypto.randomUUID():"xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g,function(e){var t=Math.random()*16|0;return(e==="x"?t:t&3|8).toString(16)})}function u(e){return e==null?e:JSON.parse(JSON.stringify(e))}function h(){if(!v){v=!0;for(var e=0;e<j.length;e++)try{j[e]()}catch(n){console.error("[EverLoop] onReady callback threw:",n)}var t=m;m=[];for(var r=0;r<t.length;r++)E(t[r])}}function E(e){if(_)return U(e);try{d.postMessage(e)}catch(r){var t=f[e.event_id];t&&(clearTimeout(t.timer),delete f[e.event_id],t.reject(new Error("EverLoop channel unavailable")))}}function l(e,t,r){var n={type:"everloop:"+e,schema_version:x,event_id:t};if(r)for(var o in r)r.hasOwnProperty(o)&&(n[o]=r[o]);var y=new Promise(function(q,L){f[t]={resolve:q,reject:L,timer:setTimeout(function(){f[t]&&(delete f[t],L(new Error("EverLoop confirmation timed out for "+e)))},R)}});return v||_?E(n):m.push(n),y}function S(e){var t=e.data||{};if(t.type==="everloop:context"){p=t.context||null,c=t.wallet||null,h();return}if(t.type==="everloop:confirm"){var r=f[t.event_id];if(!r||t.status==="pending")return;if(clearTimeout(r.timer),delete f[t.event_id],t.status==="rejected"){var n=new Error(t.reject_reason||"EverLoop rejected the request");n.status="rejected",n.reject_reason=t.reject_reason,r.reject(n)}else{var o=t.payload;o&&typeof o=="object"&&typeof o.balance=="number"&&c&&(c.balance=o.balance,typeof o.lifetime_earned=="number"&&(c.lifetime_earned=o.lifetime_earned)),r.resolve(o)}return}}function I(e){if(!(!e.ports||!e.ports.length)){var t=e.data||{};t.type==="everloop:init"&&(a.removeEventListener("message",I),k=e.origin,d=e.ports[0],d.onmessage=S,d.postMessage({type:"everloop:ready",schema_version:x}))}}function N(){d||W(T())}function T(){try{var e=a.location&&a.location.search||"",t=/[?&]everloop_preview=([^&]*)/.exec(e);if(t)return decodeURIComponent(t[1])}catch(r){}return"default"}function W(e){if(!v){_=!0;var t=a.EVERLOOP_PREVIEW||{},r=t.context&&t.context.subject||t.wallet&&t.wallet.subject||"demo";p=t.context||{studentName:"Preview Student",level:"P3",picture:null,subject:r,academicYear:"AY2026",currentLessonWeek:1},c=t.wallet||{subject:r,balance:100,lifetime_earned:100},i=u(c),console.info("%c[EverLoop] PREVIEW MODE ("+e+") \u2014 confirms are simulated locally, nothing is saved or paid.","color:#b36b00;font-weight:bold"),h()}}function U(e){var t=e.type.replace("everloop:","");console.info("[EverLoop:preview] \u2192",t,e);var r;if(t==="get-context")r=u(p);else if(t==="get-wallet")r=u(i)||{subject:e.subject,balance:0,lifetime_earned:0};else if(t==="get-inventory")r=u(b[e.subject])||[];else if(t==="get-state")r=w.hasOwnProperty(e.slot)?u(w[e.slot]):null;else if(t==="set-state")w[e.slot]=u(e.blob),r={status:"accepted",slot:e.slot};else if(t==="earn")r={status:"accepted",subject:e.subject,credited:0,suppressed:!0,balance:i?i.balance:0,lifetime_earned:i?i.lifetime_earned:0};else if(t==="purchase"){var n=i?i.balance:0;if(e.price>n)r={status:"rejected",subject:e.subject,item_key:e.item_key,balance:n,reject_reason:"insufficient_funds"};else{i.balance=n-e.price;var o=b[e.subject]||(b[e.subject]=[]);o.push({item_key:e.item_key,price:e.price,acquired_at:new Date().toISOString()}),r={status:"accepted",subject:e.subject,item_key:e.item_key,balance:i.balance}}}else t==="log-event"?r={status:"accepted"}:r={status:"accepted"};var y={type:"everloop:confirm",schema_version:x,event_id:e.event_id,status:r&&r.status||"accepted",payload:r};r&&r.reject_reason&&(y.reject_reason=r.reject_reason),setTimeout(function(){S({data:y})},0)}var P={version:O,schemaVersion:x,getContext:function(){return p?Promise.resolve(u(p)):l("get-context",s(),null)},getWallet:function(e){return c&&(e==null||c.subject===e)?Promise.resolve(u(c)):l("get-wallet",s(),{subject:e})},getInventory:function(e){return l("get-inventory",s(),{subject:e})},getState:function(e){return l("get-state",s(),{slot:e})},setState:function(e,t){return l("set-state",s(),{slot:e,blob:t})},earn:function(e){return e=e||{},l("earn",e.event_id||s(),{subject:e.subject,amount:e.amount,source:e.source})},purchase:function(e){return e=e||{},l("purchase",e.event_id||s(),{subject:e.subject,item_key:e.item_key,price:e.price})},logEvent:function(e){e=e||{};var t={event_type:e.type};return e.subject!==void 0&&(t.subject=e.subject),e.data!==void 0&&(t.data=e.data),l("log-event",e.event_id||s(),t)},onReady:function(e){typeof e=="function"&&(v?e():j.push(e))},isReady:function(){return v},isPreview:function(){return _}};a.addEventListener("message",I);var V=a.top===a.self;setTimeout(N,V?0:M),a.EverLoop=P,typeof module!="undefined"&&module.exports&&(module.exports=P)})(typeof window!="undefined"?window:void 0);
