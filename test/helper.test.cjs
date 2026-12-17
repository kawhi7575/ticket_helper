const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const src = fs.readFileSync(require.resolve('../ticket_helper.js'), 'utf8');
const config = {
    duration:10, trainDate: '2030-12-31', fromStation: 'AAA', toStation: 'BBB',
    fromName: '甲站', toName: '乙站', trainCodes: ['K1001'], seatTypes: ['硬座'], passengers: []
};
const html = "var CLeftTicketUrl='leftTicket/queryG'; var init_minPeriod='2030-12-17'; var init_maxPeriod='2030-12-31';";
function row(stock = '有') {
    return Object.assign(Array(33).fill(''), {0:'test',3:'K1001',11:'Y',13:'20301230',23:'无',29:stock}).join('|');
}
function setup() {
    const calls = [], logs = [];
    const ctx = {
        URLSearchParams, AbortSignal, console: {log(){},error(){}},
        document: {getElementById: () => ({})},
        fetch: async (url, opts) => {
            calls.push([new URL(url).pathname, opts.method || 'GET']);
            return url.endsWith('/init') ? new Response(html) :
                Response.json({status:true,data:{result:[row()]}});
        }
    };
    vm.runInNewContext(src.split('    // 启动 UI')[0] +
        'Object.assign(globalThis,{n:NetworkModule,o:OrderLogicModule,u:UIModule,preview,lookup,executeTask,stopTask,schedule,startTask});})();',ctx);
    ctx.Date = class extends Date { static now(){return Date.parse('2030-12-17T10:00:00+08:00');} };
    ctx.u.log = msg => logs.push(msg);
    return Object.assign(ctx,{calls,logs});
}
test('只查一次只允许两次 GET', async () => {
    const c = setup();
    await c.preview(config);
    assert.deepEqual(c.calls,[['/otn/leftTicket/init','GET'],['/otn/leftTicket/queryG','GET']]);
    assert.match(c.logs[0],/有余票.*硬座/);
});
test('超出官网日期范围不查票',async () => {
    const c = setup();
    await c.preview({...config, trainDate:'2031-01-01'});
    assert.equal(c.calls.length,1);
    assert.match(c.logs[0],/2030-12-31/);
});
test('拒绝未知地址或缺失配置',async () => {
    const c = setup();
    for(const page of ['',html.replace('leftTicket/queryG','https://example.org/foo')]) {
        c.fetch = async () => new Response(page);
        await assert.rejects(c.n.queryPath(config.trainDate),page ? /配置/ : /响应为空/);
    }
});
test('只提示可选席别，不替换用户的选择',async () => {
    const c = setup();
    await c.preview({...config,seatTypes:['二等座','一等座']});
    assert.match(c.logs[0],/不匹配.*软卧、硬座/);
});
test('候补和无票不提交，保留车次优先级及乘车日',async () => {
    const c = setup();
    for(const stock of ['候补','无','0']) {
        c.n.queryTickets = async () => ({status:true,data:{result:[row(stock)]}});
        assert.equal(await c.lookup(config),null);
    }
    c.n.queryTickets = async () => ({status:true,data:{result:[row().replace('K1001','K1'),row('2')]}});
    const match = await c.lookup({...config,trainCodes:['K1001','K1']});
    assert.equal(match.trainCode,'K1001');
    assert.equal(match.travelDate,'2030-12-31');
});
function mockOrder(c) {
    const ok = async () => ({status:true,data:{submitStatus:true}});
    Object.assign(c.n,{
        submitOrderRequest:ok, getInitDcPage:async () => "globalRepeatSubmitToken='x';'key_check_isChange':'y','leftTicketStr':'z'",
        checkOrderInfo:ok, getQueueCount:ok, confirmSingleForQueue:ok
    });
}
test('各步骤拒绝后不得继续',async () => {
    for(const [step,next] of [['submitOrderRequest','getInitDcPage'],['checkOrderInfo','getQueueCount'],['getQueueCount','confirmSingleForQueue']]){
        const c = setup();
        mockOrder(c);
        let continued = false;
        c.n[step] = async () => ({status:false,data:{submitStatus:true}});
        c.n[next] = async () => { continued = true; };
        const r = await c.o.executeOrderSequence({travelDate:config.trainDate},[]);
        assert.equal(r.queued,false);
        assert.equal(continued,false);
    }
});
test('排队受理不等于成功', async () => {
    const c = setup();
    mockOrder(c);
    const r = await c.o.executeOrderSequence({travelDate:config.trainDate},[]);
    assert.equal(r.queued,true);
    assert.equal(r.success,undefined);
});
test('停止后忽略仍在途的查票结果', async () => {
    const c = setup();
    c.u.getIsRunning = () => true;
    c.n.checkLoginStatus = async () => true;
    c.n.queryTickets = async () => {
        c.stopTask();
        return {status:true,data:{result:[row()]}};
    };
    let orders = 0;
    c.o.executeOrderSequence = async () => {orders++;};
    await c.executeTask(config,0);
    assert.equal(orders,0);
    assert.deepEqual(c.logs,[]);
    assert.equal(c.calls.length,1);
});
test('确认请求超时后停止且不重试',async () => {
    const c = setup();
    mockOrder(c);
    let attempts=0,stopped=false;
    c.u.getIsRunning=()=>!stopped;
    c.u.stop=()=>{stopped=true;};
    c.n.checkLoginStatus=async()=>true;
    c.n.confirmSingleForQueue=async()=>{attempts++;throw Error('timeout');};
    await c.executeTask(config,0);
    assert.equal(attempts,1);
    assert.equal(stopped,true);
    assert.match(c.logs.at(-1),/核对官网订单/);
});
test('明确勾选学生票后才按学生处理', () => {
    const {o} = setup();
    for (const checked of [false,true]) {
        const person = {passenger_type:'3',passenger_name:'TEST',isStudentTicket:checked};
        const result = o._buildPassengerStrings([person],'1');
        assert.equal(result.passengerTicketStr.split(',')[2], checked ? '3' : '1');
    }
});
const future = {...config, startTime:'2030-12-18T10:30',trainCodes:['K1','K1001']};
function background() {
    const c = setup();
    let now = c.Date.now(), running = true;
    c.Date.now = () => now;
    c.u.getIsRunning = () => running;
    c.u.stop = () => {running=false; c.stopTask();};
    c.navigator = {locks:{request:async (name,opts,fn)=>fn({name})}};
    c.n.checkLoginStatus=async()=>true;
    c.orders=[];
    c.realSequence=c.o.executeOrderSequence;
    c.o.executeOrderSequence=async train => {c.orders.push(train.trainCode); return {queued:true};};
    c.setTimeout=(fn,delay)=>{c.fire = (extra=0)=>{now+=delay+extra;fn();};};
    c.clearTimeout=()=>{delete c.fire;};
    return c;
}
test('跨日按北京时间 10:30 触发，多车均有票只提交首选',async()=>{
    const c=background();
    const expected=Date.parse('2030-12-18T02:30:00Z');
    assert.equal(c.schedule(future).start,expected);
    c.n.queryTickets=async()=>({status:true,data:{result:[row(),row().replace('K1001','K1')]}});
    const task=c.startTask(future);
    assert.equal(c.calls.length,0);
    while(c.fire){c.fire();await new Promise(resolve=>setImmediate(resolve));}
    await task;
    assert.equal(c.Date.now(),expected);
    assert.deepEqual(c.orders,['K1']);
    assert.match(c.logs.at(-1),/排队/);
});
test('首选无票时只提交备选一次',async()=>{
    const c=background();
    c.n.queryTickets=async()=>({status:true,data:{result:[row('无').replace('K1001','K1'),row()]}});
    await c.startTask({...future,startTime:''});
    assert.deepEqual(c.orders,['K1001']);
});
test('唤醒已超时，禁止补下单', async()=>{
    const c=background();
    const task=c.startTask(future);
    c.fire(86400000);
    await task;
    assert.equal(c.calls.length,0);
    assert.match(c.logs.at(-1),/错过/);
});
test('等待时停止，后续不访问官网',async()=>{
    const c=background();
    const task=c.startTask(future);
    c.u.stop();
    await task;
    assert.equal(c.calls.length,0);
    assert.equal(c.fire,undefined);
});
test('另一标签已占用时直接退出',async()=>{
    const c=background();
    c.navigator.locks.request=async(name,opts,fn)=>fn(null);
    await c.startTask(future);
    assert.equal(c.calls.length,0);
    assert.match(c.logs.at(-1),/另一标签/);
});
test('阻止过期时间、无效时长和晚于乘车日的任务',()=>{
    const c=background();
    for(const option of [{startTime:'2030-12-16T10:30'},{duration:0},{trainDate:'2030-12-17'}])
        assert.throws(()=>c.schedule({...future,...option}));
});
test('开售前 30 秒只检查配置和登录，不提前查票',async()=>{
    const c=background();
    const start=c.schedule(future).start;
    let login,query;
    c.n.checkLoginStatus=async()=>{login=c.Date.now();return true;};
    c.n.queryTickets=async()=>{query=c.Date.now();return {status:true,data:{result:[row()]}};};
    const task=c.startTask(future);
    while(c.fire){c.fire();await new Promise(resolve=>setImmediate(resolve));}
    await task;
    assert.equal(login,start-30000);
    assert.equal(query,start);
});
test('明确缺票时跳过首选，只有备选进入排队',async()=>{
    const c=background();
    mockOrder(c);
    c.o.executeOrderSequence=c.realSequence;
    let attempts=0,queued=0;
    c.n.submitOrderRequest=async()=>++attempts===1 ? {status:false,messages:['余票不足']} : {status:true};
    c.n.confirmSingleForQueue=async()=>{queued++;return {status:true,data:{submitStatus:true}};};
    c.n.queryTickets=async()=>({status:true,data:{result:[row(),row().replace('K1001','K1')]}});
    await c.startTask({...future,startTime:''});
    assert.equal(attempts,2);
    assert.equal(queued,1);
    assert.match(c.logs.at(-1),/K1001.*排队/);
});

test('G1002 初始预订收到 HTML 时说明阶段，不泄露正文或重复预订',async()=>{
    const c=background();
    c.o.executeOrderSequence=c.realSequence;
    c.n.queryPath=async()=>'/test';
    c.n.queryTickets=async()=>({status:true,data:{result:[row().replace('K1001','G1002')]}});
    c.n.incomplete=async()=> 'empty';
    let count=0;
    c.fetch=async()=>{count++;return new Response('<html>private-data</html>');};
    await c.startTask({...config,trainCodes:['G1002']});
    assert.equal(count,1);
    assert.match(c.logs.at(-1),/尚未提交入队确认.*初始预订.*HTTP 200.*网页/);
    assert.doesNotMatch(c.logs.join(''),/private-data/);
});
test('未完成订单区分匹配、其他、排队、空和无法确认',async()=>{
    const c=setup();
    const train={travelDate:'2030-12-20',trainCode:'G1002',fromStation:'CCC',toStation:'BBB'};
    const ticket={start_train_date_page:train.travelDate,stationTrainDTO:{
        station_train_code:'G1002',from_station_telecode:'CCC',to_station_telecode:'BBB'}};
    for(const [data,state] of [
        [{to_page:'db',orderDBList:[{tickets:[ticket]}]},'matched'],
        [{orderDBList:[{tickets:[{...ticket,start_train_date_page:'2030-12-19'}]}]},'other'],
        [{to_page:'cache'},'pending'],['','empty'],[null,'unknown'],[{},'unknown']]){
        c.fetch=async()=>Response.json({status:true,data});
        assert.equal(await c.n.incomplete(train),state);
    }
});
test('最终入队超时只核对订单，不重提',async()=>{
    const c=background();
    c.o.executeOrderSequence=c.realSequence;
    mockOrder(c);
    let attempts=0;
    c.n.incomplete=async()=> 'empty';
    c.n.confirmSingleForQueue=async()=>{attempts++;throw Object.assign(Error('超时'),{transient:true});};
    await c.startTask(config);
    assert.equal(attempts,1);
    assert.match(c.logs.at(-1),/入队结果未知.*确认入队.*超时/);
    assert.equal(c.fire,undefined);
});
for(const [second,expected] of [['empty',2],['pending',1],['unknown',1],['matched',1]]){
    test('初始预订空响应后复查订单 '+second+'，最多重试一次',async()=>{
        const c=background();
        c.o.executeOrderSequence=c.realSequence;
        let attempts=0,checks=0;
        c.n.incomplete=async()=>++checks===1?'empty':second;
        c.n.queryPath=async()=>'/test';
        c.n.queryTickets=async()=>({status:true,data:{result:[row()]}});
        c.fetch=async()=>{attempts++;return new Response('');};
        const task=c.startTask(config);
        await new Promise(resolve=>setImmediate(resolve));
        assert.equal(attempts,1);
        c.fire();
        await task;
        assert.equal(attempts,expected);
        assert.equal(c.fire,undefined);
    });
}
test('查询故障延迟三秒和六秒，第三次失败停止',async()=>{
    const c=background();
    c.n.queryPath=async()=>'/test';
    const times=[];
    c.fetch=async()=>{times.push(c.Date.now());return new Response('',{status:503});};
    const task=c.startTask(config);
    for(let i=0;i<2;i++){
        await new Promise(resolve=>setImmediate(resolve));
        c.fire();
    }
    await task;
    assert.deepEqual(times.map(t=>t-times[0]),[0,3000,9000]);
    assert.equal(c.orders.length,0);
});
test('登录页、限流和指定等待时间的响应不触发自动重试',async()=>{
    for (const response of [
        new Response('<html>扫码登录</html>'),
        new Response('',{status:429}),
        new Response('',{status:503,headers:{'Retry-After':'120'}})
    ]) {
        const c=setup();
        c.fetch=async()=>response;
        const result=await c.o.executeOrderSequence({trainCode:'G1002',secretStr:'test'},[]);
        assert.equal(result.retryable,false);
        assert.equal(result.confirmationSent,false);
        assert.match(result.error,/初始预订/);
    }
});
