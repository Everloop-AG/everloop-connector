/*!
 * everloop-connector.js — the package's ONLY way to talk to EverLoop.
 * v2.1.0 · schema v1 · zero dependencies · framework-agnostic.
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
 * HANDSHAKE (runs again on EVERY page the package loads, so multi-page packages work):
 *   everloop:hello (package -> host window: "a page is here", carries no data) ->
 *   everloop:init (+ transferred port) -> everloop:ready -> everloop:context (initial
 *   context + wallet snapshot) -> then request/confirm pairs keyed by event_id.
 *   The hello lets the host answer the moment this script runs instead of waiting for the
 *   page's load event, so a slow page is never mistaken for "no EverLoop here". Hosts that
 *   predate the hello still work: they send init on the iframe's load event.
 *
 * PREVIEW MODE: opened outside EverLoop (no host within ~1.5s) or with ?everloop_preview=,
 *   the connector simulates confirms locally so the Edu team can build/test every state.
 *   If a real host answers after preview started, the connector switches to it (live).
 *   Nothing is ever paid. earn mirrors the coins-OFF pilot (credited:0, suppressed:true);
 *   purchase debits a fake in-memory balance; set/get-state round-trips in memory; reads
 *   are served from window.EVERLOOP_PREVIEW.
 */(function(a){"use strict";var _=1,S="2.1.0",W=3e4,U=1500,j=[0,200,600,1200],v=null,V=null,d=!1,p=!1,f={},w=[],b=[],x=[],I=null,y=null,c=null,h={},E={},i=null;function s(){return a.crypto&&typeof a.crypto.randomUUID=="function"?a.crypto.randomUUID():"xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g,function(e){var t=Math.random()*16|0;return(e==="x"?t:t&3|8).toString(16)})}function u(e){return e==null?e:JSON.parse(JSON.stringify(e))}function L(){if(!d){d=!0;for(var e=0;e<b.length;e++)try{b[e]()}catch(n){console.error("[EverLoop] onReady callback threw:",n)}var t=w;w=[];for(var r=0;r<t.length;r++)P(t[r])}}function P(e){if(p)return g(e);try{v.postMessage(e)}catch(r){var t=f[e.event_id];t&&(clearTimeout(t.timer),delete f[e.event_id],t.reject(new Error("EverLoop channel unavailable")))}}function l(e,t,r){var n={type:"everloop:"+e,schema_version:_,event_id:t};if(r)for(var o in r)r.hasOwnProperty(o)&&(n[o]=r[o]);var m=new Promise(function(Y,N){f[t]={resolve:Y,reject:N,timer:setTimeout(function(){f[t]&&(delete f[t],N(new Error("EverLoop confirmation timed out for "+e)))},W)}});return d||p?P(n):w.push(n),m}function O(e){var t=e.data||{};if(t.type==="everloop:context"){y=t.context||null,c=t.wallet||null,L();return}if(t.type==="everloop:confirm"){var r=f[t.event_id];if(!r||t.status==="pending")return;if(clearTimeout(r.timer),delete f[t.event_id],t.status==="rejected"){var n=new Error(t.reject_reason||"EverLoop rejected the request");n.status="rejected",n.reject_reason=t.reject_reason,r.reject(n)}else{var o=t.payload;o&&typeof o=="object"&&typeof o.balance=="number"&&c&&(c.balance=o.balance,typeof o.lifetime_earned=="number"&&(c.lifetime_earned=o.lifetime_earned)),r.resolve(o)}return}}function R(e){if(!(!e.ports||!e.ports.length)){var t=e.data||{};t.type==="everloop:init"&&(a.removeEventListener("message",R),T(),V=e.origin,v=e.ports[0],v.onmessage=O,p&&(p=!1,console.warn("[EverLoop] Host connected after preview started \u2014 now live. Earlier calls were simulated.")),v.postMessage({type:"everloop:ready",schema_version:_}))}}function M(){if(!v)try{a.parent.postMessage({type:"everloop:hello",schema_version:_,doc:I,connector:S},"*")}catch(e){}}function q(){I=s(),M();for(var e=0;e<j.length;e++)j[e]>0&&x.push(setTimeout(M,j[e]))}function T(){for(var e=0;e<x.length;e++)clearTimeout(x[e]);x=[]}function A(){v||(T(),D(C()))}function C(){try{var e=a.location&&a.location.search||"",t=/[?&]everloop_preview=([^&]*)/.exec(e);if(t)return decodeURIComponent(t[1])}catch(r){}return"default"}function D(e){if(!d){p=!0;var t=a.EVERLOOP_PREVIEW||{},r=t.context&&t.context.subject||t.wallet&&t.wallet.subject||"demo";y=t.context||{studentName:"Preview Student",level:"P3",picture:null,subject:r,academicYear:"AY2026",currentLessonWeek:1},c=t.wallet||{subject:r,balance:100,lifetime_earned:100},i=u(c),console.info("%c[EverLoop] PREVIEW MODE ("+e+") \u2014 confirms are simulated locally, nothing is saved or paid.","color:#b36b00;font-weight:bold"),L()}}function g(e){var t=e.type.replace("everloop:","");console.info("[EverLoop:preview] \u2192",t,e);var r;if(t==="get-context")r=u(y);else if(t==="get-wallet")r=u(i)||{subject:e.subject,balance:0,lifetime_earned:0};else if(t==="get-inventory")r=u(h[e.subject])||[];else if(t==="get-state")r=E.hasOwnProperty(e.slot)?u(E[e.slot]):null;else if(t==="set-state")E[e.slot]=u(e.blob),r={status:"accepted",slot:e.slot};else if(t==="earn")r={status:"accepted",subject:e.subject,credited:0,suppressed:!0,balance:i?i.balance:0,lifetime_earned:i?i.lifetime_earned:0};else if(t==="purchase"){var n=i?i.balance:0;if(e.price>n)r={status:"rejected",subject:e.subject,item_key:e.item_key,balance:n,reject_reason:"insufficient_funds"};else{i.balance=n-e.price;var o=h[e.subject]||(h[e.subject]=[]);o.push({item_key:e.item_key,price:e.price,acquired_at:new Date().toISOString()}),r={status:"accepted",subject:e.subject,item_key:e.item_key,balance:i.balance}}}else t==="log-event"?r={status:"accepted"}:r={status:"accepted"};var m={type:"everloop:confirm",schema_version:_,event_id:e.event_id,status:r&&r.status||"accepted",payload:r};r&&r.reject_reason&&(m.reject_reason=r.reject_reason),setTimeout(function(){O({data:m})},0)}var k={version:S,schemaVersion:_,getContext:function(){return y?Promise.resolve(u(y)):l("get-context",s(),null)},getWallet:function(e){return c&&(e==null||c.subject===e)?Promise.resolve(u(c)):l("get-wallet",s(),{subject:e})},getInventory:function(e){return l("get-inventory",s(),{subject:e})},getState:function(e){return l("get-state",s(),{slot:e})},setState:function(e,t){return l("set-state",s(),{slot:e,blob:t})},earn:function(e){return e=e||{},l("earn",e.event_id||s(),{subject:e.subject,amount:e.amount,source:e.source})},purchase:function(e){return e=e||{},l("purchase",e.event_id||s(),{subject:e.subject,item_key:e.item_key,price:e.price})},logEvent:function(e){e=e||{};var t={event_type:e.type};return e.subject!==void 0&&(t.subject=e.subject),e.data!==void 0&&(t.data=e.data),l("log-event",e.event_id||s(),t)},onReady:function(e){typeof e=="function"&&(d?e():b.push(e))},isReady:function(){return d},isPreview:function(){return p}};a.addEventListener("message",R);var H=a.top===a.self;H||q(),setTimeout(A,H?0:U),a.EverLoop=k,typeof module!="undefined"&&module.exports&&(module.exports=k)})(typeof window!="undefined"?window:void 0);
