// ==UserScript==
// @name         智慧树题目导出
// @namespace    https://github.com/Annouimo/zhihuishu-exporter
// @version      0.2.0
// @description  将智慧树当前页面正常加载的题目导出为离线 HTML
// @match        https://studentexamcomh5.zhihuishu.com/studentReviewTestOrExam/*
// @match        https://examloop.zhihuishu.com/exam/*
// @run-at       document-start
// @grant        unsafeWindow
// @grant        GM_xmlhttpRequest
// @connect      hike-export.oss-cn-hangzhou.aliyuncs.com
// ==/UserScript==

(function bootstrap() {
  "use strict";
  let stage="入口已执行", marker;
  function bootStatus() {
    if (!document.body || document.querySelector('[data-zhs-exporter-panel]')) {
      if (marker) marker.remove();
      return;
    }
    if (!marker || !marker.isConnected) {
      marker=document.createElement("div");
      marker.style.cssText="position:fixed;bottom:16px;right:16px;z-index:2147483647;background:#222;color:#fff;padding:12px;border-radius:8px;font:13px/1.5 system-ui,sans-serif;white-space:pre-line;pointer-events:none";
      document.body.appendChild(marker);
    }
    marker.textContent="导出器 v0.2.0\n"+stage;
  }
  if (document.readyState==="loading") document.addEventListener("DOMContentLoaded",bootStatus,{once:true});
  else bootStatus();
  setInterval(bootStatus,500);
  try {
    stage="正在执行主程序";
(function run(createSession) {
  "use strict";
  const page=unsafeWindow;
  const examHost="studentexamtest.zhihuishu.com";
  const taskHost="kg-ai-run.zhihuishu.com";
  const endpoints=new Set(["getExamTestUserInfo","getExamSheetInfo","getAnswerSheetInformation","getExamQuestionInfo"]);
  const examLoop=()=>location.hostname==="examloop.zhihuishu.com" && location.pathname.startsWith("/exam/");
  const review=()=>examLoop() || (location.hostname==="studentexamcomh5.zhihuishu.com" && location.pathname.startsWith("/studentReviewTestOrExam/"));
  function endpoint(url) {
    const u=new URL(url,location.href), kind=u.pathname.split("/").pop();
    if (u.protocol!=="https:") return null;
    if (u.hostname===examHost && endpoints.has(kind)) return kind;
    if (examLoop() && u.hostname===taskHost && u.pathname==="/run/gateway/t/tch/task/task-detail-by-testId") return kind;
    return null;
  }
  let route=location.href, session=createSession(), epoch=0, busy=false;
  let panel,status,button,topicLabel;
  let hookState="正在初始化", infoState="等待试卷信息";
  function sync() {
    if (route!==location.href) {
      route=location.href; epoch++; session=createSession(); infoState="等待试卷信息";
    }
  }
  function topicName() {
    if (examLoop()) return session.snapshot().title || "智慧树试卷";
    try {
      const encoded=location.pathname.split("/")[6];
      const decoded=JSON.parse(decodeURIComponent(atob(decodeURIComponent(encoded))));
      if (typeof decoded==="string" && decoded.trim() && decoded.length<=120 && !/[\u0000-\u001f\u007f]/.test(decoded)) return decoded.trim();
    } catch (_) {}
    return "智慧树练习题目";
  }
  function fileName(topic) {
    const base=topic.replace(/[\\/:*?"<>|\u0000-\u001f\u007f]/g,"_").replace(/[. ]+$/g,"").slice(0,100).trim();
    return (base || "智慧树练习题目")+".html";
  }
  function render() {
    if (!panel) return;
    const s=session.snapshot();
    panel.hidden=!review();
    topicLabel.textContent=topicName();
    status.textContent=(s.allowed?"":(hookState==="初始化失败"?hookState:infoState)+"\n")+"已收集 "+s.items.length+" / "+(s.total||"—")+" 道题";
    button.disabled=busy || !s.allowed || !s.total || !s.items.length;
    button.textContent=busy?"正在导出…":"导出 HTML";
    button.style.background=button.disabled?"#f3f4f6":"#315bdc";
    button.style.color=button.disabled?"#777":"#fff";
    button.style.cursor=button.disabled?"default":"pointer";
  }
  function observe(url, payload, requestEpoch) {
    sync();
    if (epoch!==requestEpoch || !review()) return;
    try {
      const kind=endpoint(url);
      if (!kind) return;
      hookState="已收到目标接口响应";
      const response=typeof payload==="string"?JSON.parse(payload):payload;
      if (kind==="getExamTestUserInfo") {
        if (!response || response.code!==0 || !response.data) infoState="试卷信息响应异常";
        else {
          const d=response.data;
          if (typeof d.submitTime==="string" && d.submitTime.trim()) infoState="已提交回顾";
          else infoState="等待题目索引";
        }
      }
      if (response && response.code===(kind==="task-detail-by-testId"?200:0)) session.accept(kind,response.data);
      render();
    } catch (_) { /* Ignore unexpected payloads without touching the site's request. */ }
  }
  // Observe only successful responses from normal page requests; never send question requests.
  try {
  const originalOpen=page.XMLHttpRequest.prototype.open;
  const originalSend=page.XMLHttpRequest.prototype.send;
  const requests=new WeakMap();
  page.XMLHttpRequest.prototype.open=function(method,url,...rest) {
    const result=Reflect.apply(originalOpen,this,[method,url,...rest]);
    sync(); requests.set(this,{url:String(url),epoch});
    return result;
  };
  page.XMLHttpRequest.prototype.send=function(...args) {
    const req=requests.get(this);
    if (req) this.addEventListener("load",()=>{
      try {
        if (this.status>=200 && this.status<300) observe(this.responseURL||req.url,
          this.responseType==="json"?this.response:this.responseText,req.epoch);
      } catch (_) {}
    },{once:true});
    return Reflect.apply(originalSend,this,args);
  };
  if (typeof page.fetch==="function") {
    const originalFetch=page.fetch;
    page.fetch=function(...args) {
      sync(); const requestEpoch=epoch;
      const result=Reflect.apply(originalFetch,this,args);
      result.then(response=>{
        try {
          if (response.ok && endpoint(response.url)) {
            response.clone().json().then(data=>observe(response.url,data,requestEpoch)).catch(()=>{});
          }
        } catch (_) {}
      },()=>{});
      return result;
    };
  }
  hookState="已初始化，等待响应";
  } catch (_) { hookState="初始化失败"; }
  // All exported HTML is rebuilt with a small safe element allowlist.
  const tags=new Set("p div span br strong b em i u s sub sup ul ol li table thead tbody tr td th blockquote pre code h1 h2 h3 h4 hr".split(" "));
  const imageHost="hike-export.oss-cn-hangzhou.aliyuncs.com";
  const imageCache=new Map();
  function safeImage(src) {
    if (/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(src)) return Promise.resolve(src);
    let u;
    try {u=new URL(src,location.href);} catch (_) {return Promise.resolve(null);}
    if (u.protocol!=="https:" || u.hostname!==imageHost || u.username || u.password) return Promise.resolve(null);
    if (!imageCache.has(u.href)) imageCache.set(u.href,new Promise(resolve=>{
      try {
        GM_xmlhttpRequest({method:"GET",url:u.href,anonymous:true,responseType:"blob",timeout:12000,
          onload(r) {
            if (r.status!==200 || !r.response || !/^image\/(?:png|jpeg|gif|webp)$/i.test(r.response.type) || r.response.size>10*1024*1024) return resolve(null);
            try { if (new URL(r.finalUrl||u.href).hostname!==imageHost) return resolve(null); } catch (_) {return resolve(null);}
            const reader=new FileReader();
            reader.onload=()=>resolve(typeof reader.result==="string"?reader.result:null);
            reader.onerror=()=>resolve(null); reader.readAsDataURL(r.response);
          },onerror:()=>resolve(null),ontimeout:()=>resolve(null),onabort:()=>resolve(null)});
      } catch (_) {resolve(null);}
    }));
    return imageCache.get(u.href);
  }
  async function copyContent(html, parent, report) {
    const template=document.createElement("template");
    template.innerHTML=html;
    async function copy(node,target) {
      if (node.nodeType===3) {target.append(document.createTextNode(node.textContent));return;}
      if (node.nodeType!==1) return;
      const tag=node.localName;
      if (tag==="img") {
        const data=await safeImage(node.getAttribute("src")||"");
        if (!data) {report.missing++;target.append(document.createTextNode("[图片未能保存]"));return;}
        const img=document.createElement("img");img.src=data;img.alt=node.getAttribute("alt")||"题目图片";
        target.append(img);return;
      }
      if (["script","style","iframe","object","embed","svg","math","form","input","button","video","audio","link","meta","template"].includes(tag)) return;
      const dest=tags.has(tag)?document.createElement(tag):target;
      if (dest!==target) target.append(dest);
      for (const child of node.childNodes) await copy(child,dest);
    }
    for (const node of template.content.childNodes) await copy(node,parent);
  }
  async function exportHtml() {
    sync(); const s=session.snapshot(), exportEpoch=epoch;
    if (busy || !review() || !s.allowed || !s.items.length) return;
    if (s.items.length!==s.total && !confirm("当前仅收集 "+s.items.length+"/"+s.total+" 道题，仍要导出？")) return;
    const topic=topicName();
    busy=true;render();imageCache.clear();
    try {
      const doc=document.implementation.createHTMLDocument(topic);
      doc.documentElement.lang="zh-CN";
      const meta=doc.createElement("meta");meta.setAttribute("charset","utf-8");doc.head.prepend(meta);
      const csp=doc.createElement("meta");csp.httpEquiv="Content-Security-Policy";csp.content="default-src 'none'; img-src data:; style-src 'unsafe-inline'";doc.head.append(csp);
      const style=doc.createElement("style");style.textContent="body{max-width:800px;margin:32px auto;padding:0 20px;font:16px/1.65 system-ui,sans-serif;color:#222;background:#fff}article{padding:16px 0;border-top:1px solid #ddd}h1,h2{line-height:1.4}h1{font-size:26px}h2{font-size:17px;margin:0 0 8px}article p{margin:.2em 0}article p:empty{display:none}img{max-width:100%;height:auto;vertical-align:middle}ol{padding-left:2em;margin:.5em 0}li{margin:.25em 0}table{border-collapse:collapse}td,th{border:1px solid #ccc;padding:6px}small{color:#666}@media print{article{break-inside:avoid}}";doc.head.append(style);
      const h=doc.createElement("h1");h.textContent=topic;doc.body.append(h);
      const info=doc.createElement("p");info.textContent="已导出 "+s.items.length+" / "+s.total+" 道题"+(s.items.length!==s.total?"（不完整）":"");doc.body.append(info);
      const report={missing:0};
      for (const {number,question:q} of s.items) {
        const a=doc.createElement("article"), heading=doc.createElement("h2");
        heading.textContent=number+". "+q.type;a.append(heading);
        const stem=doc.createElement("div");await copyContent(q.content,stem,report);a.append(stem);
        if (q.options.length) {
          const list=doc.createElement("ol");list.type="A";
          for (const o of q.options) {const li=doc.createElement("li");await copyContent(o.content,li,report);if(o.correct) li.append(doc.createTextNode("（正确）"));list.append(li);}
          a.append(list);
        }
        if(q.answer || q.analysis) {
          for(const [label,value] of [["答案",q.answer],["解析",q.analysis]]) if(value) {
            const d=doc.createElement("div"),title=doc.createElement("strong");title.textContent=label+"：";d.append(title);await copyContent(value,d,report);a.append(d);
          }
        }
        doc.body.append(a);
      }
      sync();
      if (epoch!==exportEpoch || !session.snapshot().allowed || session.snapshot().revision!==s.revision) throw new Error("页面或试卷已切换，导出已取消");
      if(report.missing) {const p=doc.createElement("p");p.textContent="注意：有 "+report.missing+" 张图片未能保存，已在原位置标记。";doc.body.prepend(p);}
      const objectUrl=URL.createObjectURL(new Blob(["<!doctype html>\n"+doc.documentElement.outerHTML],{type:"text/html;charset=utf-8"}));
      const link=document.createElement("a");link.href=objectUrl;link.download=fileName(topic);
      document.body.append(link);link.click();link.remove();setTimeout(()=>URL.revokeObjectURL(objectUrl),30000);
      if(report.missing) alert("导出完成，但 "+report.missing+" 张图片未能保存。");
    } catch(e) {alert("导出失败："+e.message);}
    finally {busy=false;imageCache.clear();render();}
  }
  function mount() {
    if (panel && panel.isConnected || !document.body) return;
    panel=document.createElement("aside");panel.dataset.zhsExporterPanel="true";panel.hidden=true;
    panel.style.cssText="position:fixed;right:16px;bottom:16px;top:auto;z-index:2147483647;background:#fff;color:#222;border:1px solid #ddd;border-radius:10px;padding:12px;width:190px;box-shadow:0 4px 16px #0002;font:14px/1.5 system-ui,sans-serif";
    const label=document.createElement("strong");label.textContent="智慧树题目导出";
    topicLabel=document.createElement("div");topicLabel.style.cssText="font-size:12px;color:#666;margin-top:4px;overflow-wrap:anywhere";
    status=document.createElement("div");status.style.cssText="margin:8px 0;white-space:pre-line;overflow-wrap:anywhere";
    button=document.createElement("button");button.type="button";button.style.cssText="width:100%;padding:7px;border:1px solid #bbb;border-radius:6px;background:#f6f6f6;color:#222;cursor:pointer";button.addEventListener("click",exportHtml);
    panel.append(label,topicLabel,status,button);document.body.append(panel);render();bootStatus();
  }
  function safeMount() {
    try { sync(); mount(); render(); } catch (_) { if(panel) { panel.remove(); panel=undefined; } stage="面板挂载失败"; bootStatus(); }
  }
  if(document.readyState==="loading") document.addEventListener("DOMContentLoaded",safeMount,{once:true});else safeMount();
  setInterval(safeMount,500);
  addEventListener("pagehide",()=>{epoch++;session=createSession();render();});
})(function createSession() {
  let showAnswer=false, order=[], questions=new Map(), revision=0, title="";
  return {
    accept(kind,data) {
      if (!data || typeof data!=="object") return;
      if (kind==="task-detail-by-testId") {
        const next=typeof data.taskName==="string"?data.taskName.trim():"";
        if (next && next.length<=120 && !/[\u0000-\u001f\u007f]/.test(next) && next!==title) {
          title=next; revision++;
        }
        return;
      }
      if (kind==="getExamTestUserInfo") {
        const submitted=typeof data.submitTime==="string" && !!data.submitTime.trim();
        const nextShowAnswer=submitted && Number(data.isAllowShowDetail)===1 && Number(data.isLookAnswer)===1;
        if (nextShowAnswer!==showAnswer) revision++;
        showAnswer=nextShowAnswer;
        return;
      }
      if (kind==="getExamSheetInfo" || kind==="getAnswerSheetInformation") {
        const parts=data.partSheetVos;
        if (!Array.isArray(parts)) return;
        const next=parts.slice().sort((a,b)=>Number(a.sort)-Number(b.sort))
          .flatMap(p=>Array.isArray(p.questionSheetVos)?p.questionSheetVos.slice().sort((a,b)=>Number(a.sort)-Number(b.sort)):[])
          .map(q=>q.questionId==null?"":String(q.questionId));
        if (!next.length || new Set(next).size!==next.length || next.includes("") ||
            Number(data.questionCount)!==next.length) {
          revision++; order=[]; questions.clear(); return;
        }
        if (JSON.stringify(next)!==JSON.stringify(order)) {
          revision++;
          if (order.length) questions.clear();
          else for (const id of questions.keys()) if (!next.includes(id)) questions.delete(id);
        }
        order=next;
      } else if (kind==="getExamQuestionInfo") {
        if (data.id==null || typeof data.content!=="string") return;
        const id=String(data.id);
        if (order.length && !order.includes(id)) return;
        const options=Array.isArray(data.optionVos)?data.optionVos.slice().sort((a,b)=>Number(a.sort)-Number(b.sort))
          .map(o=>({content:typeof o.content==="string"?o.content:"",correct:o.isCorrect===true || o.isCorrect===1})):[];
        questions.set(id,{type:String(data.questionTypeName||""),content:data.content,options,
          answer:typeof data.result==="string"?data.result:"",
          analysis:typeof data.analysisVo==="string"?data.analysisVo:""});
      }
    },
    snapshot() {
      return {allowed:order.length>0,revision,title,total:order.length,items:order.flatMap((id,i)=>{
        const q=questions.get(id);
        if (!q) return [];
        return [{number:i+1,question:{...q,options:q.options.map(o=>({...o,correct:showAnswer && o.correct})),
          answer:showAnswer?q.answer:"",analysis:showAnswer?q.analysis:""}}];
      })};
    }
  };
});
    stage="主程序已初始化，等待面板挂载";
  } catch (error) {
    stage="主程序初始化异常："+(error && error.name || "Error");
  }
  bootStatus();
})();
