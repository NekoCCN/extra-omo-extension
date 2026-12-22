// Usage: bun scripts/native-wire-164.mjs /absolute/path/to/senpi/dist/bundle/chunks
import assert from 'node:assert/strict';
import { readdir } from 'node:fs/promises';
const root = process.argv[2];
const files = await readdir(root);
const { normalizeContext } = await import(`${root}/chunk-FL3GQDEO.js`);
const requests = [];
const server = Bun.serve({hostname:'127.0.0.1',port:0,async fetch(req){
  const body = await req.json();
  const path = new URL(req.url).pathname;
  requests.push({path,body});
  if (body.model==='unsupported') return Response.json({error:{message:'fixture unsupported',type:'invalid_request_error'}},{status:400});
  const response = {id:'resp_1',object:'response',status:'completed',model:'fixture',output:[],usage:{input_tokens:8,output_tokens:1,total_tokens:9}};
  const frames = path.endsWith('/responses') ? [
    {type:'response.created',response:{...response,status:'in_progress'}},
    {type:'response.output_item.added',output_index:0,item:{type:'message',id:'msg_1',role:'assistant',content:[]}},
    {type:'response.content_part.added',output_index:0,content_index:0,part:{type:'output_text',text:'',annotations:[]}},
    {type:'response.output_text.delta',output_index:0,content_index:0,delta:'OK'},
    {type:'response.output_item.done',output_index:0,item:{type:'message',id:'msg_1',role:'assistant',content:[{type:'output_text',text:'OK',annotations:[]}]}},
    {type:'response.completed',response}
  ] : [{id:'chatcmpl-1',object:'chat.completion.chunk',model:'fixture',choices:[{index:0,delta:{role:'assistant',content:'OK'},finish_reason:'stop'}]}];
  return new Response(frames.map(x=>`data: ${JSON.stringify(x)}\n\n`).join('')+'data: [DONE]\n\n',{headers:{'Content-Type':'text/event-stream'}});
}});
const ctx={systemPrompt:'SYSTEM_FIXTURE',messages:[{role:'user',content:'QUESTION_FIXTURE',timestamp:1},
  {role:'assistant',api:'openai-responses',provider:'fixture',model:'fixture',content:[{type:'toolCall',id:'call_1|fc_1',name:'lookup',arguments:{}}],timestamp:2,stopReason:'toolUse'},
  {role:'toolResult',toolCallId:'call_1|fc_1',toolName:'lookup',content:[{type:'text',text:'RESULT_FIXTURE'}],isError:false,timestamp:3}],
  tools:[{name:'lookup',description:'fixture',parameters:{type:'object',properties:{}}}]};
async function send(api,id){
  const file=files.find(f=>f.startsWith(api+'-')&&f.endsWith('.js'));
  const {stream}=await import(`${root}/${file}`);
  const model={id,name:id,provider:'fixture',api,baseUrl:`${server.url.origin}/v1`,input:['text'],contextWindow:32000,maxTokens:128,reasoning:false,cost:{input:0,output:0,cacheRead:0,cacheWrite:0}};
  const out=await stream(model,normalizeContext(structuredClone(ctx)),{apiKey:'local-test',transport:'sse',signal:AbortSignal.timeout(8000)}).result();
  if(id==='unsupported'){assert.equal(out.stopReason,'error');assert.match(out.errorMessage,/fixture unsupported/);return;}
  assert.equal(out.stopReason,'stop',out.errorMessage);assert.equal(out.content[0].text,'OK');
  const {body,path}=requests.at(-1);
  const serialized=JSON.stringify(body);
  for(const tag of ['SYSTEM_FIXTURE','QUESTION_FIXTURE','RESULT_FIXTURE'])assert.equal(serialized.split(tag).length,2,tag);
  assert.equal(body.tools.length,1);
  if(api==='openai-responses'){
    assert.equal(path,'/v1/responses');assert.equal(body.tools[0].name,'lookup');
    const call=body.input.find(x=>x.type==='function_call');assert.ok(call.call_id);assert.equal(body.input.find(x=>x.type==='function_call_output').call_id,call.call_id);
  }else{
    assert.equal(path,'/v1/chat/completions');assert.equal(body.tools[0].function.name,'lookup');
    const id=body.messages.find(x=>x.tool_calls).tool_calls[0].id;assert.ok(id);assert.equal(body.messages.find(x=>x.role==='tool').tool_call_id,id);
  }
  console.log(path,'OK',serialized.length,'chars');
}
try{
  await send('openai-responses','fixture');
  await send('openai-responses','unsupported');
  assert.equal(requests.length,2,'no automatic replay on unsupported responses');
  await send('openai-completions','fixture');
  assert.equal(requests.length,3);console.log('PASS: explicit fallback, no silent duplicate');
}finally{server.stop(true)}
