// Loopback model catalog fixture. Keep the official scripted completion server intact.
import http from 'node:http'
import { once } from 'node:events'

export const routes=['local-default','claude/opus','venice/opus','codex/gpt-6.3-astra','codex/gpt-6.3-astra-900k']
export async function catalog(provider){
  const url=new URL(provider.url)
  if(url.hostname!=='127.0.0.1')throw Error('Use the isolated provider')
  const server=http.createServer((req,res)=>{
    if(req.url==='/v1/models' && req.method==='GET'){
      res.writeHead(200,{'Content-Type':'application/json'})
      res.end(JSON.stringify({object:'list',data:routes.map(id=>({id,object:'model',owned_by:'fixture'}))}))
      return
    }
    if(req.url!=='/v1/chat/completions' || req.method!=='POST'){res.writeHead(404);res.end();return}
    const child=http.request(new URL('/v1/chat/completions',url),{
      method:'POST',headers:{'Content-Type':'application/json'}},response=>{
      res.writeHead(response.statusCode,response.headers);response.pipe(res)
    })
    child.on('error',()=>res.destroy());req.pipe(child)
  })
  server.listen(0,'127.0.0.1');await once(server,'listening')
  return {url:'http://127.0.0.1:'+server.address().port,close(){server.close();server.closeAllConnections()}}
}
