'use strict';
const fs=require('node:fs'),os=require('node:os'),path=require('node:path'),assert=require('node:assert/strict');
const Database=require('better-sqlite3');
const {SCHEMA_SQL,DB_PRAGMAS}=require('../lib/schema');
const {ScryfallQuery}=require('../lib/search-query');
const {buildSearchCountSql,buildSearchPageSql}=require('../lib/routes/search');
const {ensureSearchRevision}=require('../lib/search-revision');
const dir=fs.mkdtempSync(path.join(os.tmpdir(),'mtgdb-set-probe-')),db=new Database(path.join(dir,'test.db'));
try{
 db.pragma('page_size=16384');for(const p of DB_PRAGMAS)db.pragma(p);db.exec(SCHEMA_SQL);db.exec('DROP INDEX idx_cards_set; CREATE INDEX idx_cards_set ON cards(set_code)');ensureSearchRevision(db);
 const insert=db.prepare('INSERT INTO cards(scryfall_id,name,set_code,oracle_text,cmc) VALUES (?,?,?,?,?)');
 db.transaction(()=>{for(let i=0;i<120000;i++)insert.run('id-'+i,'Card '+(i%35000),(i%2?'ABC':'abc')+String(i%100).padStart(2,'0'),'Rules text for card '+i,i%8)})();
 const queries=['set:abc01','set:abc20','set:ABC99','set:missing'];
 function median(a){return +a.slice().sort((x,y)=>x-y)[Math.floor(a.length/2)].toFixed(3)}
 function measure(){
  const out={};
  for(const q of queries){
   const c=new ScryfallQuery(q),w=c.where(),countSql=buildSearchCountSql(c,w),page=buildSearchPageSql(c,w).pageSql;
   const count=db.prepare(countSql),stmt=db.prepare(page),params=[...w.params,...c.orderParams,175,0];
   const expected={count:count.get(...w.params),rows:stmt.all(...params)};
   const times=[];for(let i=0;i<11;i++){const t=performance.now();count.get(...w.params);stmt.all(...params);times.push(performance.now()-t)}
   out[q]={ms:median(times),plan:db.prepare('EXPLAIN QUERY PLAN '+countSql).all(...w.params).map(r=>r.detail),expected};
  }return out;
 }
 const a=measure();db.exec('DROP INDEX idx_cards_set; CREATE INDEX idx_cards_set ON cards(set_code COLLATE NOCASE)');
 const b=measure();for(const q of queries)assert.deepEqual(b[q].expected,a[q].expected);
 for(const x of [a,b])for(const v of Object.values(x))delete v.expected;
 console.log(JSON.stringify({binary:a,nocase:b},null,2));
}finally{db.close();const t=fs.realpathSync(dir);if(path.dirname(t)!==fs.realpathSync(os.tmpdir())||!path.basename(t).startsWith('mtgdb-set-probe-'))throw Error('unsafe');fs.rmSync(t,{recursive:true,force:true})}