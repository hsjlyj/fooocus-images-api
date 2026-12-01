import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import vm from 'node:vm';
const read = (path) => fs.readFileSync(new URL(`../public/${path}`, import.meta.url));

test('both entry pages advertise the same installable app and correctly sized icons', () => {
  for (const file of ['index.html','comic/index.html','comic/works/index.html']) {
    assert.match(read(file).toString(), /rel="manifest" href="\/manifest\.webmanifest"/);
    assert.match(read(file).toString(), /rel="apple-touch-icon" href="\/icons\/apple-touch-icon\.png"/);
    assert.match(read(file).toString(), /src="\/static\/pwa\.js"/);
  }
  const manifest = JSON.parse(read('manifest.webmanifest'));
  assert.equal(manifest.display,'standalone');
  assert.equal(manifest.start_url,'/');
  assert.equal(manifest.scope,'/');
  for (const size of [192,512]) {
    const icon = manifest.icons.find(x => x.sizes === `${size}x${size}` && x.purpose === 'any');
    const png = read(icon.src.slice(1));
    assert.deepEqual([png.readUInt32BE(16),png.readUInt32BE(20)],[size,size]);
  }
  assert.match(read('_headers').toString(), /manifest-src 'self'; worker-src 'self'/);
});

test('the worker caches only the offline notice and leaves credentialed and API traffic alone', async () => {
  const events = {}, stored = new Map();
  const origin = 'https://example.test';
  let network = true;
  let fetched = [];
  const cache = {put:async (key,response) => stored.set(key,response),match:async key=>stored.get(key)?.clone()};
  vm.runInNewContext(read('sw.js').toString(), {
    self:{location:{origin},addEventListener(name,handler){events[name]=handler;},clients:{claim:async()=>{}},skipWaiting:async()=>{}},
    caches:{open:async()=>cache,keys:async()=>[],delete:async()=>true},
    URL,Response,
    fetch:async request=>{fetched.push(request); if(!network) throw Error('offline'); return new Response(request === '/offline/' ? 'offline notice' : 'network', {headers:{'Content-Type':'text/html'}});},
  });
  const headers = new Headers();
  const handle = (fields) => {
    let result; events.fetch({request:{method:'GET',mode:'navigate',url:origin+'/',headers,...fields},respondWith(p){result=p;}}); return result;
  };
  let installed; events.install({waitUntil(p){installed=p;}}); await installed;
  assert.equal(stored.size,1);
  for (const path of ['/api/settings','/api/comic/plan','/v1/images/generations','/generate','/static/studio.js','/?token=ignored']) assert.equal(handle({url:origin+path}),undefined,path);
  assert.equal(handle({method:'POST'}),undefined);
  assert.equal(handle({headers:new Headers({Authorization:'Bearer test'})}),undefined);
  assert.equal(await (await handle({})).text(),'network');
  network=false;
  assert.equal(await (await handle({url:origin+'/comic/'})).text(),'offline notice');
  assert.equal(await (await handle({url:origin+'/comic/works/'})).text(),'offline notice');
  assert.equal(stored.size,1);
  assert.equal(fetched.length,4);
});