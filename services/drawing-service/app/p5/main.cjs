// SPDX-License-Identifier: AGPL-3.0-only
'use strict';
// Run under the supervisor's exclusive flock; recovery must never steal a live worker.
const deployment = require('./load-drawing-deployment.cjs');
const {service}=require('./service.cjs');
const root=process.argv[2]??deployment.root;
const fs=require('node:fs'),socket=deployment.socket;
if(fs.existsSync(socket)){if(!fs.lstatSync(socket).isSocket())throw Error('not a drawing socket');fs.unlinkSync(socket);}
const instance=service(root);
instance.ledger.recoverStoppedWorker();
instance.listen(socket,root+'/reference-ingress/upload.sock').then(()=>console.log('drawing service ready')).catch(()=>{console.error('drawing service failed to listen');process.exit(1);});
const stop=()=>{instance.close().then(()=>process.exit(0),()=>{console.error('drawing service drain failed');process.exit(1);});};
for(const signal of ['SIGINT','SIGTERM'])process.once(signal,stop);
