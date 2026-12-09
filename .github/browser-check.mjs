import assert from 'node:assert/strict';
import { chromium } from '/tmp/memrize-browser/node_modules/playwright-core/index.mjs';
import { createServer } from 'node:http';
import { mkdir, readFile } from 'node:fs/promises';
import { once } from 'node:events';
import { handler } from '../src/sign-in-message.js';
const out='/tmp/memrize-previews';
await mkdir(out,{recursive:true});
const types={html:'text/html',css:'text/css',js:'text/javascript',png:'image/png'};
const notes=[];
const s=createServer(async(req,res)=>{
  const path=new URL(req.url, process.env.MEMORY_PUBLIC_ORIGIN).pathname;
  if(path==='/sample-email'){
    const {response} = await handler({triggerSource:'CustomMessage_Authentication',request:{userAttributes:{email:'qa@example.invalid'},codeParameter:'12345678'},response:{}});
    res.setHeader('content-type','text/html');return res.end(response.emailMessage);
  }
  const file=path==='/'?'landing.html':path.slice(1);
  if(!/^[a-z.0-9-]+$/.test(file)){res.writeHead(404);return res.end();}
  try {
    let bytes=await readFile(new URL('../public/'+file,import.meta.url)); res.setHeader('content-type',types[file.split('.').at(-1)]||'text/plain');
    if(file==='landing.html')bytes=bytes.toString().replaceAll('{{startUrl}}','/signup').replaceAll('{{startLabel}}','Create free workspace').replaceAll('{{downloadUrl}}','/download/memeriz.zip');
    res.end(bytes);
  }catch{res.writeHead(404);res.end();}
});
s.listen(0,'127.0.0.1');await once(s,'listening');
const origin=process.env.MEMORY_PUBLIC_ORIGIN='http://127.0.0.1:'+s.address().port;
const b=await chromium.launch({executablePath:'/usr/bin/google-chrome',headless:true});
try {
  const page=await b.newPage({viewport:{width:1200,height:760},deviceScaleFactor:1});
  page.on('pageerror',e=>notes.push(String(e)));
  await page.goto(origin);
  const pixels=()=>page.locator('canvas').evaluate(c=>c.toDataURL());
  const a=await pixels();await page.waitForTimeout(200);assert.notEqual(await pixels(),a);
  assert.equal(await page.getByRole('link',{name:'Create free workspace'}).getAttribute('href'),'/signup');
  await page.screenshot({path:out+'/homepage-light.png'});
  await page.emulateMedia({colorScheme:'dark',reducedMotion:'reduce'});await page.waitForTimeout(120);
  const still=await pixels();await page.waitForTimeout(280);assert.equal(await pixels(),still);
  await page.screenshot({path:out+'/homepage-dark.png'});
  await page.getByRole('link',{name:'Run locally'}).click();await page.getByText('Install manually').click();
  assert.ok(await page.getByRole('link',{name:'Download the ZIP'}).isVisible());
  await page.setViewportSize({width:390,height:844});await page.goto(origin);
  assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));
  await page.screenshot({path:out+'/homepage-mobile.png'});
  await page.goto(origin+'/sample-email');
  const img=page.getByRole('img',{name:'memrize.ai'});
  assert.equal(await img.evaluate(i=>i.naturalWidth),504);
  await page.screenshot({path:out+'/signin-email.png'});
  await page.route('**/email-wordmark.png',r=>r.abort());await page.reload();
  assert.equal(await img.evaluate(i=>i.naturalWidth),0);
  const code=page.getByText('12345678',{exact:true}),link=page.getByRole('link',{name:'Sign in to memrize.ai'});
  assert.ok(await code.isVisible());assert.ok((await code.boundingBox()).y<(await link.boundingBox()).y);
  assert.equal(new URL(await link.getAttribute('href')).hash,'#code=12345678&email=qa%40example.invalid');
  assert.deepEqual(notes,[]);console.log('Desktop animation, reduced motion, dark mode, mobile layout, setup actions, email logo, code and images-off sign-in passed.');
}finally{await b.close();s.close();}
