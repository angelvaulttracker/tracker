const test = require('node:test');
const assert = require('node:assert/strict');
const sync = require('../app/safe-sync.js');
const codec = require('../app/cloud-progress.js');
const copy = x => JSON.parse(JSON.stringify(x));
function database() {
  const tables = {profiles:[{id:'alice',stock_state:[],tracker_settings:{stockSyncVersion:1},updated_at:'2026-01-01T00:00:00.000Z'}],stock_items:[],collection_progress:[]};
  const db={tables, offline:false, race:null, writes:0, client:{from(table) {
    const query={op:'select',filters:[],payload:null,single:false,
      select(){return this;},eq(k,v){this.filters.push(x=>x[k]===v);return this;},
      maybeSingle(){this.single=true;return this;},
      update(x){this.op='update';this.payload=copy(x);return this;},
      insert(x){this.op='insert';this.payload=copy(x);return this;},
      upsert(x,opts){this.op='upsert';this.payload=copy(x);this.opts=opts;return this;},
      delete(){this.op='delete';return this;},
      async then(resolve,reject){try {
        if(db.offline)return resolve({data:null,error:new Error('offline')});
        if(this.op==='update' && db.race){const race=db.race;db.race=null;race(tables);}
        let selected=tables[table].filter(x=>this.filters.every(f=>f(x)));
        if(this.op==='select')return resolve({data:this.single?copy(selected[0] || null):copy(selected),error:null});
        db.writes++;
        if(this.op==='update')selected.forEach(x=>Object.assign(x,copy(this.payload)));
        if(this.op==='delete')tables[table]=tables[table].filter(x=>!selected.includes(x));
        if(['insert','upsert'].includes(this.op)) {
          const rows=Array.isArray(this.payload)?this.payload:[this.payload];selected=[];
          for(const row of rows) {
            const old=tables[table].find(x=>table==='collection_progress'?x.user_id===row.user_id && x.sonny_id===row.sonny_id:x.id===row.id);
            if(old && this.op==='insert')return resolve({data:null,error:new Error('duplicate')});
            if(old){if(!this.opts?.ignoreDuplicates)Object.assign(old,row);selected.push(old);}
            else {const value={updated_at:'2026-01-01T00:00:00.000Z',...row};tables[table].push(value);selected.push(value);}
          }
        }
        resolve({data:copy(selected),error:null});
      }catch(error){reject(error);}}
    };return query;
  }}};return db;
}
const user={id:'alice'};
const item=(id,price=10)=>({id,quantity:1,status:'available',price});
test('two stock devices merge independent edits and preserve copy photos',async()=>{
  const db=database();db.tables.profiles[0].stock_state=[item('rabbit'),{...item('cat'),collectionCopies:[{notes:'gift',customPhoto:'data:image/png;base64,abc'}]}];
  const a=new sync.ProfileSession(db.client,user),b=new sync.ProfileSession(db.client,user);
  const av=await a.load(),bv=await b.load();av.stock[0].price=20;bv.stock[1].price=30;
  await a.save(av.stock);await b.save(bv.stock);
  assert.equal(db.tables.profiles[0].stock_state.find(x=>x.id==='rabbit').price,20);
  assert.equal(db.tables.profiles[0].stock_state.find(x=>x.id==='cat').price,30);
  assert.equal(db.tables.profiles[0].stock_state.find(x=>x.id==='cat').collectionCopies[0].customPhoto,'data:image/png;base64,abc');
});
test('same stock field conflict never overwrites cloud or local copies',async()=>{
  const db=database();db.tables.profiles[0].stock_state=[item('rabbit')];
  const a=new sync.ProfileSession(db.client,user),b=new sync.ProfileSession(db.client,user);
  const av=await a.load(),bv=await b.load();av.stock[0].price=20;bv.stock[0].price=30;
  await a.save(av.stock);await assert.rejects(b.save(bv.stock),{code:'SYNC_CONFLICT'});
  assert.equal(db.tables.profiles[0].stock_state[0].price,20);assert.equal(bv.stock[0].price,30);
});
test('stock CAS retries a competing settings save without losing either edit',async()=>{
  const db=database();db.tables.profiles[0].stock_state=[item('rabbit')];
  const a=new sync.ProfileSession(db.client,user);const av=await a.load();av.stock[0].price=20;
  db.race=t=>{t.profiles[0].tracker_settings.theme='pink';t.profiles[0].updated_at='2026-02-01T00:00:00.000Z';};
  await a.save(av.stock);assert.equal(db.tables.profiles[0].stock_state[0].price,20);assert.equal(db.tables.profiles[0].tracker_settings.theme,'pink');
});
test('empty canonical stock stays empty and does not resurrect legacy rows',async()=>{
  const db=database();db.tables.stock_items=[{user_id:'alice',id:'old',sonny_id:'cat',quantity:1,price:10}];
  const a=new sync.ProfileSession(db.client,user);assert.deepEqual((await a.load()).stock,[]);
});
test('legacy stock merges disjoint records without writing during hydration',async()=>{
  const db=database();db.tables.profiles[0].tracker_settings={};db.tables.profiles[0].stock_state=[item('rabbit')];db.tables.stock_items=[{user_id:'alice',id:'cat',sonny_id:'cat',quantity:1,price:10}];
  const a=new sync.ProfileSession(db.client,user);assert.equal((await a.load()).stock.length,2);assert.equal(db.writes,0);assert.equal(db.tables.stock_items.length,1);
});
test('conflicting legacy stock is blocked and both histories remain intact',async()=>{
  const db=database();db.tables.profiles[0].tracker_settings={};db.tables.profiles[0].stock_state=[item('rabbit')];db.tables.stock_items=[{user_id:'alice',id:'rabbit',quantity:2,price:10}];
  await assert.rejects(new sync.ProfileSession(db.client,user).load(),{code:'SYNC_CONFLICT'});assert.equal(db.writes,0);
});
test('stock offline save retains baseline and succeeds after reconnect',async()=>{
  const db=database();const a=new sync.ProfileSession(db.client,user);await a.load();db.offline=true;
  await assert.rejects(a.save([item('rabbit')]),/offline/);assert.deepEqual(a.base.stock,[]);db.offline=false;
  await a.save([item('rabbit')]);assert.equal(db.tables.profiles[0].stock_state.length,1);
});
test('two collection devices merge changes to different Sonnies',async()=>{
  const db=database();const a=new sync.ProgressSession(db.client,user,codec),b=new sync.ProgressSession(db.client,user,codec);await a.load();await b.load();
  await a.save({rabbit:{status:'have',ownedCount:1,ownedDetails:[{notes:'gift'}]}});
  const result=await b.save({cat:{status:'diso'}});assert.equal(result.rabbit.ownedDetails[0].notes,'gift');assert.equal(result.cat.status,'diso');assert.equal(db.tables.collection_progress.length,2);
});
test('collection same-item conflict preserves the winning copy details',async()=>{
  const db=database();db.tables.collection_progress=codec.buildRows({rabbit:{status:'have',notes:'before'}},'alice').rows;
  const a=new sync.ProgressSession(db.client,user,codec),b=new sync.ProgressSession(db.client,user,codec);const av=await a.load(),bv=await b.load();av.rabbit.notes='A';bv.rabbit.notes='B';await a.save(av);
  await assert.rejects(b.save(bv),{code:'SYNC_CONFLICT'});assert.equal(codec.buildProgress(db.tables.collection_progress).rabbit.notes,'A');
});
test('collection CAS stops a same-row race after read',async()=>{
  const db=database();db.tables.collection_progress=codec.buildRows({rabbit:{status:'have',notes:'before'}},'alice').rows;
  const a=new sync.ProgressSession(db.client,user,codec);const local=await a.load();local.rabbit.notes='local';
  db.race=t=>{t.collection_progress[0].notes='remote';t.collection_progress[0].updated_at='2099-01-01T00:00:00.000Z';};
  await assert.rejects(a.save(local),{code:'SYNC_CONFLICT'});assert.equal(db.tables.collection_progress[0].notes,'remote');
});
test('saving one account cannot modify another account',async()=>{
  const db=database();db.tables.profiles.push({id:'bob',stock_state:[item('bob-copy')],tracker_settings:{stockSyncVersion:1},updated_at:'2026-01-01'});
  const a=new sync.ProfileSession(db.client,user);await a.load();await a.save([item('alice-copy')]);assert.equal(db.tables.profiles.find(x=>x.id==='bob').stock_state[0].id,'bob-copy');
});
test('explicit legacy reconciliation keeps disjoint records and transfers metadata',async()=>{
  const db=database();db.tables.profiles[0].tracker_settings={};db.tables.profiles[0].stock_state=[{...item('rabbit'),collectionCopies:[{customPhoto:'photo'}]},item('tracker-only')];db.tables.stock_items=[{user_id:'alice',id:'rabbit',quantity:2,price:30,status:'available'},{user_id:'alice',id:'stock-only',quantity:1,price:5}];
  const a=new sync.ProfileSession(db.client,user);const result=await a.resolveStockSource('stock-page');assert.equal(result.stock.length,3);assert.equal(result.stock.find(x=>x.id==='rabbit').quantity,2);assert.equal(result.stock.find(x=>x.id==='rabbit').collectionCopies[0].customPhoto,'photo');assert.equal(db.tables.stock_items.length,2);assert.equal(result.settings.stockSyncVersion,1);
});
