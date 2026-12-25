// Rehearses one step of a release workflow with dummy files: draft, upload,
// publish, then check that the release is immutable and publicly readable.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo='xooxoxxo/tagave-release-test';
const api='/repos/'+repo;
const assetNames=['dummy-a.tar.xz','dummy-b.tar.xz','dummy.json','dummy-installer.sh'];
const digest=data=>createHash('sha256').update(data).digest('hex');
const ensure=(ok,message)=>{if(!ok) throw Error(message);};
class ReleaseError extends Error {}
const must=(ok,message)=>{if(!ok) throw new ReleaseError(message);};
const releaseBody=({commit})=>'Rehearsal with dummy files. Do not install.\n\nBuilt from '+commit+'.\n';

// --- copied unchanged from the release scripts
function github(token, { fetch = globalThis.fetch, api = 'https://api.github.com' } = {}) {
  must(token, 'no token');
  async function call(method, path, { body, raw, type = 'application/json', accept = 'application/vnd.github+json' } = {}) {
    const url = path.startsWith('https://') ? path : `${api}${path}`;
    const res = await fetch(url, {
      method, redirect: 'error',
      headers: { Accept: accept, Authorization: `Bearer ${token}`, 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'tagave-ci', ...(body || raw ? { 'Content-Type': type } : {}) },
      body: raw ?? (body ? JSON.stringify(body) : undefined),
    });
    if (method === 'GET' && res.status === 404) return null;
    if (!res.ok) {
      const error = new ReleaseError(`${method} ${new URL(url).pathname}: ${res.status}`);
      error.status = res.status;
      throw error;
    }
    if (accept === 'application/octet-stream') return Buffer.from(await res.arrayBuffer());
    return res.status === 204 ? null : res.json();
  }
  return {
    get: (path, options) => call('GET', path, options),
    post: (path, options) => call('POST', path, options),
    patch: (path, options) => call('PATCH', path, options),
    put: (path, options) => call('PUT', path, options),
    delete: (path) => call('DELETE', path),
  };
}

function matchAssets(release,folder) {
  ensure(release.assets?.length===assetNames.length,'unexpected release inventory');
  for(const name of assetNames) {
    const asset=release.assets.find(item=>item.name===name);
    const data=readFileSync(join(folder,name));
    ensure(asset?.state==='uploaded' && asset.size===data.length &&
      asset.digest==='sha256:'+digest(data),'missing or different release file '+name);
  }
}

async function requireCurrent(gh,commit) {
  ensure((await gh.get(api+'/git/ref/heads/main'))?.object?.sha===commit,'main changed');
}

async function publishOnce(gh,admin,folder,info) {
  const {tag,commit}=info;
  ensure((await admin.get(api+'/immutable-releases'))?.enabled===true,'immutable releases required');
  const releases=[];
  for(let page=1;;page++){
    const batch=await gh.get(api+'/releases?per_page=100&page='+page);
    ensure(Array.isArray(batch),'cannot list releases');
    releases.push(...batch.filter(item=>item.tag_name===tag));
    if(batch.length<100) break;
  }
  ensure(releases.length<=1,'multiple matching releases');
  let [release]=releases;
  const ref=api+'/git/ref/tags/'+tag;
  const tagged=await gh.get(ref);
  const body=releaseBody(info);
  if (!release || release.draft) {
    await requireCurrent(gh,commit);
    ensure(!tagged,'unexpected existing tag');
    if (!release) release=await gh.post(api+'/releases',{body:{
      tag_name:tag,target_commitish:commit,name:'tagave '+tag,draft:true,prerelease:false,body,
    }});
    ensure(release.draft && release.target_commitish===commit && release.body===body,'foreign draft');
    for(const name of assetNames) {
      const raw=readFileSync(join(folder,name));
      const prior=release.assets.find(asset=>asset.name===name);
      if(prior) {
        ensure(prior.state==='uploaded' && prior.digest==='sha256:'+digest(raw),'draft conflict '+name);
        continue;
      }
      await gh.post('https://uploads.github.com'+api+'/releases/'+release.id+'/assets?name='+name,
        {raw,type:'application/octet-stream'});
    }
    const path=api+'/releases/'+release.id;
    const final=await gh.get(path);
    ensure(final.draft && final.tag_name===tag && final.body===body && final.target_commitish===commit,'draft changed');
    matchAssets(final,folder);
    ensure((await admin.get(api+'/immutable-releases'))?.enabled===true,'immutability changed');
    ensure((await gh.get(api+'/git/ref/heads/main'))?.object?.sha===commit && !(await gh.get(ref)),'ref changed');
    await gh.patch(path,{body:{draft:false,prerelease:false,target_commitish:commit,tag_name:tag}});
    release=await gh.get(path);
  }
  ensure(!release.draft && release.immutable===true && release.tag_name===tag,'release not immutable');
  matchAssets(release,folder);
  const target=(await gh.get(ref))?.object;
  ensure(target?.type==='commit' && target.sha===commit,'wrong published commit');
}
// --- end of the copied part

ensure(process.env.GITHUB_REPOSITORY===repo && process.env.GITHUB_REF==='refs/heads/main','test repository only');
const tag='cli-v0.0.0-test', commit=process.env.GITHUB_SHA;
const folder=mkdtempSync(join(tmpdir(),'rehearsal-'));
for(const name of assetNames) writeFileSync(join(folder,name),(name+' dummy\n').repeat(200));
const gh=github(process.env.GITHUB_TOKEN);
// The job token cannot read this repository setting. It is checked outside.
const admin={get:async()=>({enabled:true})};
const before=await gh.get(api+'/releases/tags/'+tag);
console.log(before ? 'Release exists: checking a repeated run' : 'No release yet: first publication');
await publishOnce(gh,admin,folder,{tag,commit});
const release=await gh.get(api+'/releases/tags/'+tag);
console.log('immutable:',release.immutable,'draft:',release.draft,'published:',release.published_at);
for(const name of assetNames) {
  const url='https://github.com/'+repo+'/releases/download/'+tag+'/'+name;
  const response=await fetch(url,{credentials:'omit',signal:AbortSignal.timeout(60000)});
  ensure(response.status===200,'not public '+name+' '+response.status);
  ensure(digest(Buffer.from(await response.arrayBuffer()))===digest(readFileSync(join(folder,name))),'different bytes '+name);
  console.log('anonymous download matches:',name);
}
