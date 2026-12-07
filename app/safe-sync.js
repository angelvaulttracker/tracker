(function(root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  root.SONNY_SAFE_SYNC = api;
})(typeof globalThis === 'undefined' ? window : globalThis, function() {
  const clone = x => x == null ? x : JSON.parse(JSON.stringify(x));
  function stable(x) {
    if (Array.isArray(x)) return '[' + x.map(stable).join(',') + ']';
    if (x && typeof x === 'object') return '{' + Object.keys(x).sort().map(k => JSON.stringify(k)+':'+stable(x[k])).join(',') + '}';
    return JSON.stringify(x);
  }
  const equal = (a,b) => stable(a) === stable(b);
  const nextStamp = previous => new Date(Math.max(Date.now(), (Date.parse(previous) || 0) + 1)).toISOString();
  function conflict(label) {
    const error = new Error(`Another device changed ${label}. Your local changes are kept. Reload cloud data before editing this item again.`);
    error.code = 'SYNC_CONFLICT'; return error;
  }
  function merge(base, local, remote, label = 'this item') {
    if (equal(local, base)) return clone(remote);
    if (equal(remote, base) || equal(local, remote)) return clone(local);
    if (!local || !remote || !base || Array.isArray(local) || Array.isArray(remote) || typeof local !== 'object' || typeof remote !== 'object') throw conflict(label);
    const result = {};
    for (const key of new Set([...Object.keys(base),...Object.keys(local),...Object.keys(remote)])) {
      const value = merge(base[key], local[key], remote[key], label);
      if (value !== undefined) result[key] = value;
    }
    return result;
  }
  function mergeRecords(base, local, remote) {
    const maps = [base, local, remote].map(items => new Map((items || []).map(x => [x.id,x])));
    const result = [];
    for (const id of new Set([...maps[2].keys(),...maps[1].keys(),...maps[0].keys()])) {
      const item = merge(maps[0].get(id),maps[1].get(id),maps[2].get(id),`stock item ${id}`);
      if (item) result.push(item);
    }
    return result;
  }
  function legacyStock(rows) {
    return (rows || []).map(x => ({id:x.id,sonnyId:x.sonny_id || '',name:x.name || '',series:x.series || '',quantity:Number(x.quantity)||1,status:x.status || 'available',justTrading:!!x.just_trading,price:Number(x.price)||0,soldHistory:x.sold_history || [],createdAt:x.created_at}));
  }
  function reconcileStock(profile, legacy) {
    const result = new Map((profile || []).map(x => [x.id,clone(x)]));
    for (const item of legacy) {
      const old = result.get(item.id);
      if (!old) {result.set(item.id,item);continue;}
      for (const key of ['quantity','status','justTrading','price']) {
        if (!equal(old[key] ?? item[key],item[key])) { const error=conflict('the older stock lists'); error.legacyStockConflict=true; throw error; }
      }
      result.set(item.id,{...item,...old});
    }
    return [...result.values()];
  }
  class ProfileSession {
    constructor(client, user) {this.client=client;this.user=user;this.base=null;this.queue=Promise.resolve();}
    async read() {
      const {data,error}=await this.client.from('profiles').select('id,tracker_settings,stock_state,updated_at').eq('id',this.user.id).maybeSingle();
      if(error)throw error;
      return data;
    }
    async load() {
      let row=await this.read();
      if (!row) {
        const {error}=await this.client.from('profiles').upsert({id:this.user.id,email:this.user.email || null},{onConflict:'id',ignoreDuplicates:true});
        if(error)throw error; row=await this.read();
      }
      if (!row) throw new Error('Could not load your account profile.');
      let items=Array.isArray(row.stock_state)?row.stock_state:[];
      if (!row.tracker_settings?.stockSyncVersion) {
        const {data,error}=await this.client.from('stock_items').select('id,sonny_id,name,series,quantity,status,just_trading,price,sold_history,created_at').eq('user_id',this.user.id);
        if(error)throw error; items=reconcileStock(items,legacyStock(data));
      }
      this.base={stock:clone(items),settings:clone(row.tracker_settings || {})};
      return clone(this.base);
    }
    async resolveStockSource(preference) {
      if (!['tracker','stock-page'].includes(preference)) throw new Error('Choose a stock source.');
      const row=await this.read(); if(!row)throw conflict('your account');
      if(row.tracker_settings?.stockSyncVersion) return this.load();
      const {data,error}=await this.client.from('stock_items').select('id,sonny_id,name,series,quantity,status,just_trading,price,sold_history,created_at').eq('user_id',this.user.id);
      if(error)throw error;
      const profile=Array.isArray(row.stock_state)?row.stock_state:[], legacy=legacyStock(data);
      const backup={profile,legacy,createdAt:new Date().toISOString()};
      if(typeof localStorage !== 'undefined') localStorage.setItem('sonny-stock-reconciliation-backup-v1',JSON.stringify(backup));
      const sources=preference === 'tracker' ? [legacy,profile] : [profile,legacy];
      const items=new Map();
      for(const list of sources)for(const item of list)items.set(item.id,{...items.get(item.id),...item});
      const payload={stock_state:[...items.values()],tracker_settings:{...(row.tracker_settings || {}),stockSyncVersion:1},updated_at:nextStamp(row.updated_at)};
      const result=await this.client.from('profiles').update(payload).eq('id',this.user.id).eq('updated_at',row.updated_at).select('id');
      if(result.error)throw result.error;if(!result.data?.length)throw conflict('your stock');
      return this.load();
    }
    save(stock, settings) {
      const snapshot=clone({stock,settings});
      const job=this.queue.then(()=>this.saveNow(snapshot.stock,snapshot.settings));
      this.queue=job.catch(()=>{});return job;
    }
    async saveNow(stock, settings) {
      if(!this.base) throw new Error('Load your cloud account before saving changes.');
      const baseline=clone(this.base);
      for(let attempt=0;attempt<4;attempt++) {
        const row=await this.read();if(!row)throw conflict('your account');
        let remote=Array.isArray(row.stock_state)?row.stock_state:[];
        if(!row.tracker_settings?.stockSyncVersion) {
          const {data,error}=await this.client.from('stock_items').select('id,sonny_id,name,series,quantity,status,just_trading,price,sold_history,created_at').eq('user_id',this.user.id);
          if(error)throw error;remote=reconcileStock(remote,legacyStock(data));
        }
        const nextStock=stock === undefined ? remote : mergeRecords(baseline.stock,stock,remote);
        const nextSettings=settings === undefined ? row.tracker_settings : merge(baseline.settings,settings,row.tracker_settings || {},'your settings');
        const payload={stock_state:nextStock,tracker_settings:{...nextSettings,stockSyncVersion:1},updated_at:nextStamp(row.updated_at)};
        const {data,error}=await this.client.from('profiles').update(payload).eq('id',this.user.id).eq('updated_at',row.updated_at).select('id');
        if(error)throw error;
        if(data?.length) {this.base={stock:clone(nextStock),settings:clone(payload.tracker_settings)};return clone(this.base);}
      }
      throw conflict('your stock');
    }
  }
  class ProgressSession {
    constructor(client,user,codec) {this.client=client;this.user=user;this.codec=codec;this.base=null;}
    async load() {
      const {data,error}=await this.client.from('collection_progress').select('sonny_id,status,notes,wishlist_rank,collected_at,wishlist_added_at,progress_data,updated_at').eq('user_id',this.user.id);
      if(error)throw error;this.base=this.codec.buildProgress(data || []);return clone(this.base);
    }
    async save(local) {
      if(!this.base)throw new Error('Load your cloud collection before saving changes.');
      const baseline=clone(this.base);
      const {data,error}=await this.client.from('collection_progress').select('sonny_id,status,notes,wishlist_rank,collected_at,wishlist_added_at,progress_data,updated_at').eq('user_id',this.user.id);
      if(error)throw error;
      const remote=this.codec.buildProgress(data || []);
      const merged=merge(baseline,local,remote,'this Sonny');
      const remoteRows=new Map((data || []).map(x=>[x.sonny_id,x]));
      const {rows}=this.codec.buildRows(merged,this.user.id);
      const nextRows=new Map(rows.map(x=>[x.sonny_id,x]));
      // Check the complete merge before writing; then update only changed rows.
      for(const id of new Set([...Object.keys(remote),...Object.keys(merged)])) {
        if(equal(remote[id],merged[id]))continue;
        const old=remoteRows.get(id),next=nextRows.get(id);
        if(next) next.updated_at=nextStamp(old?.updated_at);
        let query;
        if(!old) {if(!next)continue;query=this.client.from('collection_progress').insert(next).select('sonny_id');}
        else if(!next) query=this.client.from('collection_progress').delete().eq('user_id',this.user.id).eq('sonny_id',id).eq('updated_at',old.updated_at).select('sonny_id');
        else query=this.client.from('collection_progress').update(next).eq('user_id',this.user.id).eq('sonny_id',id).eq('updated_at',old.updated_at).select('sonny_id');
        const result=await query;if(result.error)throw result.error;
        if(!result.data?.length)throw conflict('this Sonny');
        if(merged[id])this.base[id]=clone(merged[id]);else delete this.base[id];
      }
      this.base=clone(merged);return clone(merged);
    }
  }
  function offerStockReconciliation(error, session, reload) {
    if(!error.legacyStockConflict || typeof document === 'undefined' || document.querySelector('#stock-reconciliation')) return;
    const dialog=document.createElement('dialog');dialog.id='stock-reconciliation';dialog.className='stock-reconciliation';
    const title=document.createElement('h2');title.textContent='Choose your stock values';
    const copy=document.createElement('p');copy.textContent='Your tracker and stock page saved different quantities, prices, or statuses for the same items. Choose which values to keep for those items. Items found in only one list will all be kept. Original lists stay available as recovery copies.';
    const feedback=document.createElement('p');feedback.setAttribute('role','status');
    dialog.append(title,copy,feedback);
    for(const [label,value] of [['Keep tracker values','tracker'],['Keep stock-page values','stock-page']]) {
      const button=document.createElement('button');button.type='button';button.textContent=label;
      button.addEventListener('click',async()=>{
        const buttons=[...dialog.querySelectorAll('button')];buttons.forEach(x=>x.disabled=true);
        feedback.textContent='Saving your choice...';
        try {await session.resolveStockSource(value);dialog.close();dialog.remove();await reload();}
        catch(problem){feedback.textContent=problem.message;buttons.forEach(x=>x.disabled=false);}
      });dialog.append(button);
    }
    const later=document.createElement('button');later.type='button';later.textContent='Decide later';later.addEventListener('click',()=>{dialog.close();dialog.remove();});dialog.append(later);
    document.body.append(dialog);dialog.showModal();
  }
  return {clone,equal,merge,mergeRecords,reconcileStock,legacyStock,ProfileSession,ProgressSession,offerStockReconciliation};
});
