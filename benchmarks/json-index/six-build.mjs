import {build} from 'esbuild'
import {precisionBundle} from '../../client/src/components/jsonEditor/precisionBundle.mjs'
await build({entryPoints:[process.argv[3]||'six-worker.js'],outdir:process.argv[2]+'/web',bundle:true,splitting:true,
 external:['url','module','fs','path','crypto','os','child_process','worker_threads','util','perf_hooks'],platform:'browser',format:'esm',target:'es2022',minify:true,loader:{'.wasm':'file'},
 plugins:[{name:'precision',setup(b){
 b.onLoad({filter:/precisionBundle\.mjs$/},()=>({contents:'export function precisionBundle(){return '+JSON.stringify(precisionBundle())+'}'}))
 }}]})
