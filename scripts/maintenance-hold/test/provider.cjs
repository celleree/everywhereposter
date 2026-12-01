'use strict';
const http = require('node:http');
const fs = require('node:fs');
let counts = {alpha: 0, beta: 0, gamma: 0};
const wait = () => new Promise(resolve => setTimeout(resolve, 100));
let slowPending = false;
http.createServer(async (req, res) => {
  if (req.url === '/api/posts') { res.end('synthetic upstream'); return; }
  if (req.url === '/slow-status') { res.end(slowPending ? 'GET /slow pending' : 'idle'); return; }
  if (req.url === '/slow') {
    slowPending = true;
    while (!fs.existsSync('/signals/http-ack')) await wait();
    res.end('accepted before maintenance');
    slowPending = false;
    return;
  }
  if (req.method !== 'POST' || req.url !== '/api/v1/statuses' || req.headers.authorization !== 'Bearer fixture-token') {
    console.log('unexpected request');
    res.writeHead(403).end();
    return;
  }
  let payload = '';
  for await (const chunk of req) payload += chunk;
  const matches = ['alpha', 'beta', 'gamma'].filter(name => payload.includes('drain-fixture-' + name));
  if (matches.length !== 1) {
    console.log('unexpected payload');
    res.writeHead(400).end();
    return;
  }
  const name = matches[0];
  console.log('received ' + name + ' ' + ++counts[name]);
  if (name === 'alpha') while (!fs.existsSync('/signals/ack')) await wait();
  if (name === 'gamma') while (!fs.existsSync('/signals/gamma-ack')) await wait();
  res.writeHead(200, {'content-type': 'application/json'}).end(JSON.stringify({id: 'mock-' + name}));
  console.log('acknowledged ' + name);
}).listen(8000, '0.0.0.0');
