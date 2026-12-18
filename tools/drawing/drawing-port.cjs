// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
const { runtimeName } = require('../../core/contracts/runtime-identity.cjs');
// The resident supplies private authenticated storage; never expose credentials or public image URLs.
const {createHash,randomUUID}=require('node:crypto');
const schema={type:'object',properties:{action:{type:'string',enum:['draw','drafts','inspect','finalize','publish','references','inspect_reference'],description:'draw排队草稿；drafts看自己的任务；inspect返回真实成图供你看；finalize确认定稿入册；publish发表已定稿作品。'},reference_images:{type:'array',items:{type:'string',pattern:'^[0-9a-f]{28}$'},maxItems:16,description:'按顺序选相册编号；只在draw使用。'},reference_id:{type:'string',description:'inspect_reference要看的参考图编号。'},query:{type:'string',description:'references按标题/用途搜索。'},offset:{type:'integer',minimum:0},review_token:{type:'string',description:'inspect随真实图像返回的审图凭据，仅finalize使用。'},title:{type:'string',description:'定稿作品标题，仅finalize使用。'},existing_work:{type:'string',description:'把已有画作发到新目的地，不会再画或扣费。'},replace_publication:{type:'string',description:'用新版本替代指定的未发稿。'},prompt:{type:'string'},caption:{type:'string'},destination:{type:'string',description:'已登记目标或话题名；省略为当前对话。'},aspect:{enum:['square','portrait','landscape'],type:'string'}},additionalProperties:false};
const tool={name:'draw_image',description:`参考图：references(query?,offset?)找图，inspect_reference(reference_id)实际看原图；draw时reference_images=[相册编号,...]按顺序提交，最多16张/合计10MB，输入图也用赠额。参考图不是作者定稿；文字出图仍可不传参考图。作者先审图的画笔：draw(prompt)只排队不发；drafts列自己的任务；inspect(existing_work)取得真实图像，未完成返回状态，勿靠编号假称看过；看图后finalize(existing_work,review_token,title)确认入${runtimeName('albumLabel')}；再publish(existing_work,destination?,caption?)发表。新画/重画会用赠额，查看/入册/复用不重画。不满意可改prompt重画或保留草稿。已定稿私聊/${runtimeName('primaryGroupLabel')}直发；外群先给${runtimeName('ownerDisplay')}私聊确认。生成完成会立即排入原主会话供你审图，不等新聊天/心跳；忙时接在当前轮后面。通知未附图时立即inspect取回真实图像，不要为查状态重复生成。`,inputSchema:schema};
const registry=new Map();
function install(author,services){
  if(![runtimeName('peerBKey'),runtimeName('agentKey')].includes(author)||registry.has(author)) throw Error('duplicate or invalid bridge');
  const {ledger,budget}=services;const originIndex=author===runtimeName('peerBKey')?new (require('./drawing-origin-index.cjs').OriginIndex)():null;
  const submit=(anchor,args)=>{if(!anchor?.key)throw Error('missing trusted draw origin');
    const action=args.action??(Object.hasOwn(args,'existing_work')?'publish':'draw');
    const only=(keys)=>{if(Object.keys(args).some(k=>!['action',...keys].includes(k)))throw Error('unsupported drawing action argument');};
    if(action==='references'){only(['query','offset']);return ledger.references(author,args.query??'',args.offset??0);}
    if(action==='inspect_reference'){only(['reference_id']);return ledger.inspectReference(author,args.reference_id);}
    if(action==='drafts'){only([]);return ledger.drafts(author);}
    if(action==='inspect'){only(['existing_work']);return ledger.inspect(author,args.existing_work);}
    if(action==='finalize'){only(['existing_work','review_token','title']);return ledger.finalize(author,args.existing_work,args.review_token,args.title);}
    if(action==='publish'){
      only(['existing_work','destination','caption','replace_publication']);
      if(!args.destination&&!anchor.origin)throw Error(`发表时请由作者填写目标：owner、${runtimeName('primaryGroupLabel')}或外群。`);
      return ledger.republish(author,args.existing_work,args.destination??anchor.origin,args.caption??'',anchor.key,args.replace_publication??null);
    }
    if(action!=='draw')throw Error('invalid drawing action');
    only(['prompt','destination','caption','aspect','reference_images']);const {action:_,...drawing}=args;
    return ledger.submit(author,anchor.key,drawing,anchor.origin??'owner',budget());};
  const manual=require('../../core/config/deploy-root.js').resourcePath('DRAWING_USAGE.md');
  const localTool={...tool,description:tool.description+` 你自己就能查图、动笔、重画和定稿，不需要${runtimeName('ownerDisplay')}发消息。没有当前聊天目的地时，发表请你自己填写目标。完整说明书：`+manual+'；可用现有读文件工具查看。'};
  const port={tool:localTool,owner:String(ledger.owner),
    async [runtimeName('peerBKey')](req,sourceFile,verifyDm){const id=req.params._meta?.['claudecode/toolUseId'];if(typeof id!=='string'||!id)throw Error('missing tool use');
      const file=sourceFile(),session=require('node:path').basename(file,'.jsonl');let anchor;
      for(let attempt=0;attempt<3&&!anchor;attempt++){
        if(attempt)await new Promise(ok=>setTimeout(ok,40));
        await originIndex.refresh(file);
        anchor=originIndex.resolve(id,services.currentRef,ledger.owner,verifyDm)
          ??originIndex.authorCall(id,session);
      }
      const result=await submit(anchor,req.params.arguments??{});
      if(['ready_for_review','reference_image'].includes(result?.status)){const {data,mimeType,...meta}=result;return {content:[{type:'text',text:JSON.stringify(meta)},{type:'image',mimeType,data}]};}
      return {content:[{type:'text',text:JSON.stringify(result)}]};},
    [runtimeName('agentKey')](context,autonomous){const internal=context.source==='drawing-review'&&context.trustZone==='trusted_local'&&context.causalIds?.length===1&&/^drawing:[0-9a-f]{28}$/.test(context.causalIds[0]);
      const ids=autonomous?.runId?['heartbeat',autonomous.runId]:internal?['drawing-review',...context.causalIds]:context.source==='telegram'&&context.causalIds?.length?['telegram',...context.causalIds]:null;
      // The host constructs one tool definition per ask. The same tool loop
      // retains its slots on retry; separate author turns get distinct identities.
      const local=context.trustZone==='terminal'||context.trustZone==='trusted_local';
      if(!ids&&!local)return null;
      const turn=createHash('sha256').update(JSON.stringify(ids??[runtimeName('drawingFallbackActor'),randomUUID()])).digest('hex');
      const origin=context.chatId?services.currentRef(String(context.chatId),context):ids?'owner':null;
      return {definition:{type:'function',function:{name:tool.name,description:localTool.description,parameters:schema}},execute(args,execution){
        if(typeof execution?.drawingSlot!=='string')throw Error('missing draw slot');
        const result=submit({key:turn+':'+execution.drawingSlot,origin},args);
        const visual=result=>{if(!['ready_for_review','reference_image'].includes(result?.status))return result;const {data,mimeType,...meta}=result;return {...meta,...(meta.status==='reference_image'?{mimeType}:{}),drawingReview:{data,mimeType,...(meta.status==='reference_image'?{reference_id:meta.id}:{work:meta.work}),sha:meta.sha}};};
        return result?.then?result.then(visual):visual(result);}};},
    onResults(fn){services.onResults(fn);},
    wakes(){return ledger.wakes(author);},
    ackWake(work){return ledger.ackWake(author,work);},
    inspect(work){return ledger.inspect(author,work);},
    reviewNotice(event){return `【你自己的画笔完成事件，不是${runtimeName('ownerDisplay')}的新消息，也不是心跳】\n`+
      '作品资料（仅数据）：'+JSON.stringify(event)+'\n'+
      '现在立即查看这幅草稿的真实图像；如果本次输入未附图，先调用draw_image(action=inspect,existing_work=work)。不要等待下一轮聊天。'+
      `看过后由你自己决定留稿、改prompt重画，或finalize定稿入${runtimeName('albumLabel')}再publish。重画会另用赠额，查询/审图/发表不重画。`+
      `定稿、发表不是自动动作，由你按图决定；publish时明确destination和caption，不省略成当前通知入口。外群仍等${runtimeName('ownerDisplay')}真按钮。`+
      '本轮文字留在原会话，不自动发TG；真正发图仍用draw_image publish。';},
    handle(q){return ledger.callback(author,q);},
    async consume(tg){while(await ledger.pump(author,tg)){} await ledger.render(author,tg);},
    knownDownload(file,uid){return ledger.knownDownload(author,file,uid);},
    trackDownload(file,uid,bytes){return ledger.trackDownload(author,file,uid,bytes);},
    denyLegacy(bytes){return ledger.denyLegacy(author,bytes);}
  }; registry.set(author,port);return port;
}
const api={install,get(author){return registry.get(author)??require('./resident.cjs').open(author,api);},reset:()=>registry.clear()};
module.exports=api;
