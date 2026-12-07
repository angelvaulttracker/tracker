const test=require('node:test'),assert=require('node:assert/strict'),fs=require('node:fs'),vm=require('node:vm');
const store=require('../app/stock-store.js');
const source=fs.readFileSync(require('node:path').join(__dirname,'../app/app.js'),'utf8');
function fn(name){const start=source.indexOf('function '+name+'('),end=source.indexOf('\nfunction ',start+1);return source.slice(start,end);}
function setup(){let stock=[];const context=vm.createContext({window:{SONNY_STOCK_STORE:store},crypto:{randomUUID:()=> 'sale-rabbit'},progress:{rabbit:{status:'have',ownedCount:2,ownedDetails:[{customName:'A',notes:'gift',customPhoto:'photo-A',purchasedPrice:23,condition:'mint',tradedFor:['cat']},{customName:'B',notes:'second',customPhoto:'photo-B',purchasedPrice:42}]}},getStatus:id=>context.progress[id]?.status || 'missing',getOwnedCount:id=>context.progress[id]?.status==='have'?context.progress[id].ownedDetails.length:0,getOwnedDetails:id=>context.progress[id]?.status==='have'?context.progress[id].ownedDetails:[],getOwnedDetail:(id,i)=>context.progress[id].ownedDetails[i],getActiveCollectedCopyIndex:()=>0,createBlankOwnedDetail:()=>({notes:''}),setActiveCollectedCopyIndex:()=>{},loadLocalStockItems:()=>JSON.parse(JSON.stringify(stock)),saveLocalStockItems:x=>stock=JSON.parse(JSON.stringify(x)),saveProgress:()=>{},setSaveState:()=>{},applyFilters:()=>{},closeCollectedDetailModal:()=>{},renderStockPanel:()=>{},trackSiteEvent:()=>{},getCatalogName:x=>x.name,displayName:x=>x.name,displaySeries:()=> 'Animals',stockNameForItem:()=> 'Rabbit'});vm.runInContext(fn('moveCollectedItemToStock')+'\n'+fn('sendStockItemBackToCollectionInTracker'),context);return {context,stock:()=>stock};}
test('selected duplicate copy round-trips notes photos price and history without changing its sibling',()=>{
 const {context:c,stock}=setup(),original=JSON.stringify(c.progress.rabbit.ownedDetails[1]);c.moveCollectedItemToStock({id:'rabbit',name:'Rabbit'},1);assert.equal(c.progress.rabbit.ownedDetails[0].customName,'A');assert.equal(stock()[0].collectionCopies[0].customPhoto,'photo-B');c.sendStockItemBackToCollectionInTracker('sale-rabbit');assert.equal(JSON.stringify(c.progress.rabbit.ownedDetails[1]),original);assert.equal(stock().length,0);
});
test('two transferred copies share one stock group and return with their own metadata',()=>{
 const {context:c,stock}=setup();c.moveCollectedItemToStock({id:'rabbit',name:'Rabbit'},0);c.moveCollectedItemToStock({id:'rabbit',name:'Rabbit'},0);assert.equal(stock()[0].quantity,2);assert.equal(c.progress.rabbit.status,'missing');c.sendStockItemBackToCollectionInTracker('sale-rabbit');c.sendStockItemBackToCollectionInTracker('sale-rabbit');assert.deepEqual(Array.from(c.progress.rabbit.ownedDetails,x=>x.customName),['A','B']);assert.equal(stock().length,0);
});
test('legacy untracked units do not consume a transferred copy snapshot',()=>{
 const first=store.takeCopy({quantity:2,collectionCopies:[{customName:'mine',customPhoto:'photo'}]},{notes:''});assert.equal(first.detail.customPhoto,undefined);assert.equal(first.remaining.length,1);const second=store.takeCopy({quantity:1,collectionCopies:first.remaining},{notes:''});assert.equal(second.detail.customPhoto,'photo');
});
test('both stock pages use a shared key and migration preserves legacy recovery records',()=>{
 const values=new Map([['sonny-stock-shelf-v1',JSON.stringify([{id:'a',quantity:1,collectionCopies:[{notes:'gift'}]}])],['sonny-stock-shelf-local-v2',JSON.stringify([{id:'b',quantity:2}])]]);const storage={getItem:k=>values.get(k) || null,setItem:(k,v)=>values.set(k,v)};assert.equal(store.load(storage).length,2);store.save(storage,[]);assert.equal(store.load(storage).length,0);assert.equal(JSON.parse(values.get('sonny-stock-shelf-v1'))[0].collectionCopies[0].notes,'gift');
});
test('legacy and current backups restore complete stock, including an intentionally empty shelf',()=>{
 const detail={customPhoto:'photo',notes:'gift'};
 for(const key of [store.KEY,...store.LEGACY]) {
   assert.equal(store.fromBackup({[key]:[{id:'copy',collectionCopies:[detail]}]})[0].collectionCopies[0].customPhoto,'photo');
   assert.deepEqual(store.fromBackup({[key]:[]}),[]);
 }
 assert.equal(store.fromBackup({}),undefined);
});
