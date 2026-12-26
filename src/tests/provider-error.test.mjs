import {test} from 'node:test';
import assert from 'node:assert/strict';
import {ProviderAttempt} from '../../bin/bridge/provider-error.js';

const fail=(attempt,extra={})=>attempt.failure({provider:'deepseek',stopReason:'error',...extra});

test('structured HTTP failures preserve existing codes and bounded retry metadata',()=>{
  for(const [status,code,kind,retryable] of [
    [401,'AUTH_FAILED','account',false],
    [402,'INSUFFICIENT_BALANCE','account',false],
    [403,'PROVIDER_ERROR','rejected',false],
    [408,'PROVIDER_ERROR','timeout',false],
    [409,'PROVIDER_ERROR','overload',true],
    [429,'RATE_LIMITED','rate_limit',true],
    [503,'PROVIDER_ERROR','overload',true],
    [501,'PROVIDER_ERROR','overload',false],
    [504,'PROVIDER_ERROR','timeout',false],
    [524,'PROVIDER_ERROR','timeout',false],
    [505,'PROVIDER_ERROR','overload',false],
  ]){
    const attempt=new ProviderAttempt();
    attempt.observeResponse({status,headers:{'retry-after-ms':'172800000'}});
    const error=fail(attempt,{errorMessage:'remote body with https://secret.invalid/?key=private'});
    assert.equal(error.code,code);
    assert.deepEqual(error.transport,{kind,status,retryAfterMs:86_400_000,retryable});
    assert.doesNotMatch(error.message,/remote|secret|private|invalid/);
  }
});

test('only a connection failure before any response is retryable',()=>{
  const network=Object.assign(new TypeError('fetch failed'),{
    cause:Object.assign(new Error('connect failed'),{code:'ECONNREFUSED'}),
  });
  let attempt=new ProviderAttempt();
  let error=fail(attempt,{error:network});
  assert.equal(error.code,'NETWORK_ERROR');
  assert.deepEqual(error.transport,{kind:'network',retryable:true});
  attempt=new ProviderAttempt();
  error=fail(attempt,{error:new TypeError('fetch failed')});
  assert.deepEqual(error.transport,{kind:'network',retryable:false});
  attempt=new ProviderAttempt();
  error=fail(attempt,{error:Object.assign(new Error('socket reset'),{code:'ECONNRESET'})});
  assert.deepEqual(error.transport,{kind:'network',retryable:false});
  attempt=new ProviderAttempt();
  attempt.observeResponse({status:200,headers:{}});
  error=fail(attempt,{error:network});
  assert.equal(error.code,'PROVIDER_ERROR');
  assert.deepEqual(error.transport,{kind:'interrupted',retryable:false});
  attempt=new ProviderAttempt();
  attempt.observeStream({type:'response.output_text.delta',delta:'partial'});
  error=fail(attempt,{error:network});
  assert.deepEqual(error.transport,{kind:'interrupted',retryable:false});
});

test('usage, timeouts and untrusted error strings cannot authorize a retry or an account state',()=>{
  let attempt=new ProviderAttempt();
  attempt.observeResponse({status:503,headers:{'retry-after':'2'}});
  let error=fail(attempt,{usage:{input:1,output:0,totalTokens:1}});
  assert.deepEqual(error.transport,{kind:'overload',status:503,retryAfterMs:2000,retryable:false});
  attempt=new ProviderAttempt();
  attempt.observeResponse({status:503,headers:{}});
  error=fail(attempt,{output:true});
  assert.deepEqual(error.transport,{kind:'overload',status:503,retryable:false});
  attempt=new ProviderAttempt();
  error=fail(attempt,{error:new Error('request timed out after 30s')});
  assert.equal(error.code,'PROVIDER_ERROR');
  assert.deepEqual(error.transport,{kind:'timeout',retryable:false});
  attempt=new ProviderAttempt();
  error=fail(attempt,{error:new Error('401 invalid API key; insufficient balance')});
  assert.equal(error.code,'PROVIDER_ERROR');
  assert.deepEqual(error.transport,{kind:'unknown',retryable:false});
  assert.doesNotMatch(error.message,/API key|balance|401/);
});
