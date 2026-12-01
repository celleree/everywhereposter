"""Run the bound prior launcher, worker and provider adapter on a disposable internal bridge."""
from concurrent.futures import ThreadPoolExecutor
import ast
import json
import os
from pathlib import Path
import re
import subprocess
import sys
from tempfile import mkdtemp
import time
from uuid import uuid4

here = Path(__file__).resolve().parent
from importlib import import_module
sys.path.insert(0, str(here.parent))
request_hold = import_module('hold').hold
engine = 'ae69896a-24a0-4492-8e0a-375db3ec719e'
if os.getuid() != 1000 or os.geteuid() != 1000 or os.environ.get('WSL_DISTRO_NAME') != 'Ubuntu':
    raise SystemExit('Wrong executor')
if not __debug__: raise SystemExit('Assertions must be enabled')
os.umask(0o077)
name = 'drainlab-' + uuid4().hex[:12]
label = 'ep.drain.fixture=' + name
attempt = Path(mkdtemp(prefix='ep-hold-attempt-'))
private = attempt / 'empty-config'
private.mkdir()
signals = attempt / 'signals'
control = attempt / 'control'
for folder in (signals, control):
    folder.mkdir()
    folder.chmod(0o755)
cli = ['/usr/bin/docker', '--config', str(private), '--host', 'unix:///var/run/docker.sock']
pg = 'sha256:71e27bf60b70bded003791b5573f8b808365613f341df20ffcf0c1ed7bc13ddf'
redis = 'sha256:37aa82f9fdff30517603b2e2c5376b34b106d353c2b508262260d3bb0d2c21ba'
temporal = 'sha256:607d68caa111338d754771efb876c92dfcdae06d056e4530bb31cd0f37406e6a'
node = 'sha256:b21fe589dfbe5cc39365d0544b9be3f1f33f55f3c86c87a76ff65a02f8f5848e'
app = 'sha256:b98b88c4e484389a76f719e6226d244e1f11587cc65f081afc0bfbc8d63b086d'
candidate = 'sha256:e5460a07684b025a35ac28fc11cb1aa027ffd88d2eb98e49144c74700a2228a4'
nginx = 'sha256:65645c7bb6a0661892a8b03b89d0743208a18dd2f3f17a54ef4b76fb8e2f2a10'
db = 'postgresql://fixture@pg:5432/app_fixture'
net = None
roles = {}
runs = {}


def d(*args, limit=15):
    result = subprocess.run(cli+list(args), capture_output=True, text=True, timeout=limit,
                            env={'HOME':str(private), 'PATH':'/usr/bin:/bin', 'LC_ALL':'C'})
    if result.returncode:
        raise RuntimeError(args[0]+' failed: '+(result.stderr.strip() or result.stdout.strip())[-800:])
    if args[0]=='logs': return (result.stdout+'\n'+result.stderr).strip()
    return result.stdout.strip()


def mark(note):
    print(note, flush=True)
    with (attempt/'result.log').open('a') as log:
        print(note, file=log)


def verify_engine():
    assert d('info', '--format', '{{.ID}}') == engine


def inspect(role):
    row = json.loads(d('container', 'inspect', roles[role]))[0]
    assert row['Id'] == roles[role] and row['Config']['Labels']['ep.drain.fixture'] == name
    return row


def mount(path, dest):
    return ['--mount', f'type=bind,src={path},dst={dest},readonly']


def make(role, image, mem, options, env, args):
    flags = [v for k,value in env.items() for v in ('--env',k+'='+value)]
    rid = d('container', 'create', '--pull=never', '--name', name+'-'+role, '--label', label,
            '--network', net, '--network-alias', role, '--dns', '127.0.0.1', '--restart=no',
            '--security-opt=no-new-privileges', '--cpus=2', '--cpuset-cpus',cpus,
            '--memory',mem,'--memory-swap',mem,'--pids-limit','512','--no-healthcheck',
            '--log-opt','max-size=6m','--log-opt','max-file=2', *options, *flags, image, *args)
    roles[role] = rid
    row = inspect(role)
    assert row['Image'] == image and not row['HostConfig']['Privileged'] and not row['HostConfig']['PortBindings']
    assert row['HostConfig']['NetworkMode']==net and len(row['NetworkSettings']['Networks'])==1
    assert all(m['Type'] != 'bind' or (((Path(m['Source']).is_relative_to(here.parent) or Path(m['Source']).is_relative_to(attempt)) and
           (not m['RW'] or (((m['Source']==str(control) and role in ('prior','candidate','interrupted')) or
            (m['Source']==str(attempt/'stale-control') and role=='stale')))))) for m in row['Mounts'])
    d('container','start',rid)
    networks=inspect(role)['NetworkSettings']['Networks']
    assert len(networks)==1 and next(iter(networks.values()))['NetworkID']==net


def execute(role,*args):
    return d('exec',roles[role],*args)


def logs(role):
    return d('logs',roles[role])


def until(label_, fn, seconds=80, transient=False):
    stop = time.monotonic()+seconds
    last_error = ''
    while time.monotonic() < stop:
        try:
            if fn(): return
        except RuntimeError as error:
            if not transient: raise
            last_error = str(error)
        time.sleep(1)
    raise RuntimeError('Deadline: '+label_+' '+last_error)


def sql(query, database='app_fixture'):
    return execute('pg','psql','-XqAt','-v','ON_ERROR_STOP=1','-U','fixture','-d',database,'-c',query)


def workflow(op, which):
    output=execute('driver','node','/lab/workflow.cjs',name,op,which,*([runs[which]] if op=='history' else []))
    if op=='start':
        assert re.fullmatch(r'[0-9a-f-]{36}',output)
        runs[which]=output
        return
    return json.loads(output)


def db_rows():
    return sql('SELECT id,state,"releaseId" FROM "Post" ORDER BY id').splitlines()


def run():
    global net
    verify_engine()
    for img in [app,candidate,nginx,pg,redis,temporal,node]:
        assert d('image','inspect','--format','{{.Id}}',img)==img
    source = (here.parents[1]/'ci/verify-release-image.py').read_bytes()
    migrate, = [ast.literal_eval(n.value) for n in ast.parse(source).body if isinstance(n,ast.Assign)
               and isinstance(n.targets[0],ast.Name) and n.targets[0].id=='NODE_MIGRATE']
    (signals/'migrate.cjs').write_text(migrate)
    net=d('network','create','--internal','--driver','bridge','--label',label,name)
    n=json.loads(d('network','inspect',net))[0]
    assert n['Id']==net and n['Internal'] and not n['EnableIPv6'] and n['Labels']['ep.drain.fixture']==name
    mark('Fixture '+name+' on internal development bridge, ports unpublished')
    make('pg',pg,'384m',['--tmpfs','/var/lib/postgresql/data:rw,nosuid,nodev,size=256m'],
         dict(POSTGRES_USER='fixture',POSTGRES_DB='app_fixture',POSTGRES_HOST_AUTH_METHOD='trust'),[])
    until('fresh database',lambda:sql('SELECT 1')=='1',transient=True)
    make('redis',redis,'64m',['--user=999:999','--entrypoint','redis-server','--tmpfs','/data:rw,nosuid,size=16m,uid=999,gid=999'],{},['--save','','--appendonly','no'])
    make('temporal',temporal,'1g',['--cap-drop=ALL','--tmpfs','/tmp:rw,nosuid,size=64m'],
         dict(DB='postgres12',DB_PORT='5432',POSTGRES_SEEDS='pg',POSTGRES_USER='fixture',POSTGRES_PWD='',
              DBNAME='fixture_temporal',VISIBILITY_DBNAME='fixture_visibility',ENABLE_ES='false',
              DEFAULT_NAMESPACE=name,SKIP_ADD_CUSTOM_SEARCH_ATTRIBUTES='true',TEMPORAL_VERSION_CHECK_DISABLED='1',
              BIND_ON_IP='0.0.0.0',GOMAXPROCS='2',
              SQL_MAX_CONNS='10',SQL_MAX_IDLE_CONNS='5',SQL_VIS_MAX_CONNS='5',SQL_VIS_MAX_IDLE_CONNS='2',LOG_LEVEL='warn'),[])
    tcli=['temporal','--address','127.0.0.1:7233','--namespace',name]
    until('fixture namespace',lambda:bool(execute('temporal',*tcli,'operator','namespace','describe')),100,True)
    for key in ['organizationId','postId']:
        execute('temporal',*tcli,'operator','search-attribute','create','--name',key,'--type','Text')
    make('provider',node,'96m',['--cap-drop=ALL','--read-only','--user','1000:1000',
         *mount(here/'provider.cjs','/lab/provider.cjs'),*mount(signals,'/signals'),'--entrypoint','node'],{},['/lab/provider.cjs'])
    setup=['--tmpfs','/config','--tmpfs','/uploads','--tmpfs','/tmp:rw,nosuid,size=96m']
    make('driver',app,'512m',[*setup,'--entrypoint','node','--cap-drop=ALL','--workdir','/app',
         *mount(here/'workflow.cjs','/lab/workflow.cjs'),
         *mount(signals,'/signals')],dict(DATABASE_URL=db),['-e','setInterval(()=>{},10000)'])
    d('exec',roles['driver'],'node','-e',(signals/'migrate.cjs').read_text(),limit=90)
    assert sql('SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL')=='21'
    sql('''INSERT INTO "Organization" (id,name,"updatedAt") VALUES ('fixture-org','Synthetic',now());
      INSERT INTO "Integration" (id,"internalId","organizationId",name,"providerIdentifier",type,token,"updatedAt")
        VALUES ('fixture-int','fixture-social','fixture-org','Synthetic','mastodon','social','fixture-token',now());
      INSERT INTO "Post" (id,"publishDate","organizationId","integrationId",content,"group",settings,image,"updatedAt")
        SELECT v,now()+interval '1 day','fixture-org','fixture-int','drain-fixture-'||v,v,'{}','[]',now()
        FROM (VALUES ('alpha'),('beta')) AS lab(v);''')
    appenv=dict(DATABASE_URL=db,REDIS_URL='redis://redis:6379',TEMPORAL_ADDRESS='temporal:7233',TEMPORAL_NAMESPACE=name,
                MAIN_URL='http://app:5000',FRONTEND_URL='http://app:5000',NEXT_PUBLIC_BACKEND_URL='http://app:5000/api',
                BACKEND_INTERNAL_URL='http://localhost:3000',JWT_SECRET='synthetic-fixture-only',IS_GENERAL='true',AUTH_TRUSTED_PROXY_CIDRS='127.0.0.1/32',
                DISABLE_POSTIZ_MCP='true',DISABLE_REGISTRATION='true',NEXT_TELEMETRY_DISABLED='1',STORAGE_PROVIDER='local',
                UPLOAD_DIRECTORY='/uploads',OPENAI_API_KEY='synthetic-fixture-only',MASTODON_URL='http://provider:8000')
    worker_opts = [*setup,'--entrypoint','node','--workdir','/app/apps/orchestrator',
                   *mount(here.parent/'worker.cjs','/lab/worker.cjs'),
                   *mount(here.parent/'deliveries.cjs','/lab/deliveries.cjs'),
                   '--mount',f'type=bind,src={control},dst=/maintenance']
    (control/'format').write_bytes(import_module('hold').FORMAT)
    def start_worker(role, image):
        options = worker_opts.copy()
        if role == 'stale':
            stale = attempt/'stale-control'
            stale.mkdir()
            (stale/'open').write_text('abandoned-before-start\n')
            options[-1] = f'type=bind,src={stale},dst=/maintenance'
        make(role,image,'1700m',options,appenv,['--experimental-require-module','/lab/worker.cjs'])

    def event(role, kind):
        for line in logs(role).splitlines():
            if line.startswith('{"event":'):
                item = json.loads(line)
                if item['event'] == kind: return item
        if not inspect(role)['State']['Running']: raise RuntimeError(role+' exited: '+logs(role)[-900:])

    def arm(role):
        entry = event(role,'READY_HELD')
        assert entry['queues'] == 32 and (control/'active').exists()
        temp = control/'permit.new'
        temp.write_text(entry['epoch']+'\n')
        temp.replace(control/'open')
        until(role+' polling', lambda:event(role,'POLLING'))

    # Expose two synthetic ingress routes analogous to the public and direct listeners.
    config = attempt/'nginx.conf'
    config.write_text('worker_processes 1; worker_shutdown_timeout 0; error_log /var/log/maintenance-nginx.log notice; events {} http {server {listen 8080; listen 8081; include /notice.conf; '
                      'location = /slow {proxy_pass http://provider:8000;} location / {proxy_pass http://provider:8000;}}}')
    config.chmod(0o644)
    make('gateway',nginx,'96m',['--entrypoint','nginx',*mount(config,'/nginx.conf'),*mount(here.parent/'drain-gateway.sh','/drain-gateway.sh'),
         *mount(here.parent/'notice.conf','/notice.conf'),*mount(control,'/maintenance')],{},
         ['-c','/nginx.conf','-g','daemon off;'])
    def edge(held):
        js = """(async()=>{for (const [port,method] of [[8080,'GET'],[8081,'POST']]) {
          const r=await fetch('http://gateway:'+port+'/api/posts',{method});
          const text=await r.text();
          if(process.argv[1]==='held' ? !(r.status===503 && r.headers.get('retry-after')==='60' &&
            r.headers.get('cache-control')==='no-store' && text.includes('already scheduled')) :
            !(r.status===200 && text==='synthetic upstream')) process.exitCode=1;
        }})();"""
        execute('driver','node','-e',js,'held' if held else 'open')

    edge(True)
    start_worker('stale',app)
    until('stale cold-start refusal',lambda:not inspect('stale')['State']['Running'])
    assert inspect('stale')['State']['ExitCode']!=0 and 'Unexpected preexisting permit' in logs('stale')
    start_worker('prior',app)
    until('prior ready held', lambda:event('prior','READY_HELD'),240)
    (control/'open').write_text('stale-epoch\n')
    edge(True)
    assert not event('prior','POLLING')
    request_hold(control)
    arm('prior')
    edge(False)
    sql("""UPDATE "Post" SET "publishDate"=now()+interval '50 seconds' WHERE id='beta' """)
    workflow('start','beta')
    until('beta parked on timer',lambda:workflow('history','beta')['timer'])
    workflow('start','alpha')
    until('fake provider accepted alpha',lambda:'received alpha 1' in logs('provider'))
    # Keep one already-admitted HTTP request open across the gateway generation change.
    jobs=ThreadPoolExecutor(max_workers=2)
    slow=jobs.submit(d,'exec',roles['driver'],'node','-e',
        "fetch('http://gateway:8080/slow').then(r=>r.text()).then(console.log)",limit=60)
    until('upstream request admitted',lambda:'GET /slow ' in execute('provider','node','-e',
        "fetch('http://localhost:8000/slow-status').then(r=>r.text()).then(console.log)"))
    request_hold(control)
    edge(True)
    drain=jobs.submit(d,'exec',roles['gateway'],'sh','/drain-gateway.sh',limit=140)
    until('gateway retiring old workers',lambda:'gracefully shutting down' in execute('gateway','cat','/var/log/maintenance-nginx.log'))
    assert not drain.done()
    (signals/'http-ack').touch()
    assert slow.result()=='accepted before maintenance' and drain.result()=='HTTP_DRAIN_RETIRED'
    jobs.shutdown()
    edge(True)
    until('prior draining', lambda:event('prior','DRAINING'))
    assert not event('prior','POLLING_STOPPED') and logs('provider')=='received alpha 1'
    mark('Notice on both listeners; prior worker draining with provider response outstanding')
    (signals/'ack').touch()
    until('prior worker exited',lambda:not inspect('prior')['State']['Running'],100)
    status=inspect('prior')['State']
    assert status['ExitCode']==0 and not status['Error'] and not status['OOMKilled'], logs('prior')[-900:]
    assert event('prior','POLLING_STOPPED')['queues']==32
    assert event('prior','DELIVERIES_SETTLED')['count']==1 and 'alpha|PUBLISHED|mock-alpha' in db_rows()
    alpha=workflow('history','alpha')
    assert not alpha['failed'] and alpha['deliveries']==[{'attempt':1,'ack':['mock-alpha']}]
    assert logs('provider').splitlines()==['received alpha 1','acknowledged alpha']
    assert event('prior','CLOSED_HELD') and not (control/'active').exists()
    mark('All 32 workers stopped cleanly; Temporal recorded exactly one accepted alpha delivery')

    make('migrator',candidate,'512m',[*setup,'--entrypoint','node','--workdir','/app'],dict(DATABASE_URL=db),
         ['-e','setInterval(()=>{},10000)'])
    manifests=ast.parse(source).body
    listing,=[ast.literal_eval(n.value) for n in manifests if isinstance(n,ast.Assign)
              and isinstance(n.targets[0],ast.Name) and n.targets[0].id=='NODE_MIGRATIONS']
    expected=json.loads(execute('migrator','node','-e',listing))
    applied=dict(row.split('|') for row in sql('SELECT migration_name,checksum FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL').splitlines())
    assert all(expected.get(k)==v for k,v in applied.items())
    assert expected.keys()-applied.keys()=={'20261122000000_facebook_publication_receipt'}
    d('exec',roles['migrator'],'node','-e',migrate,limit=90)
    assert sql('SELECT count(*) FROM "_prisma_migrations" WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL')==str(len(expected))
    until('beta due under hold',lambda:workflow('history','beta')['fired'],100)
    assert workflow('history','beta')['parkedAfterTimer'] and 'beta|QUEUE|' in db_rows()
    start_worker('candidate',candidate)
    until('candidate ready held',lambda:event('candidate','READY_HELD'),240)
    edge(True)
    assert not event('candidate','POLLING') and workflow('history','beta')['parkedAfterTimer']
    assert logs('provider').splitlines()==['received alpha 1','acknowledged alpha']
    mark('Sole fixture migration applied; beta due and parked through exact candidate startup')
    arm('candidate')
    expected_rows=['alpha|PUBLISHED|mock-alpha','beta|PUBLISHED|mock-beta']
    until('published receipts',lambda:db_rows()==expected_rows,120)
    for which in ['alpha','beta']:
        until(which+' completed',lambda:workflow('history',which)['completed'])
        hist=workflow('history',which)
        assert not hist['failed'] and hist['deliveries']==[{'attempt':1,'ack':['mock-'+which]}]
    edge(False)
    assert logs('provider').splitlines()==['received alpha 1','acknowledged alpha','received beta 1','acknowledged beta']
    mark('Candidate completed both prior runs; one matching external request and saved release ID per post')
    # Unexpected death leaves the persistent active claim. A cold replacement must refuse to poll.
    sql('''INSERT INTO "Post" (id,"publishDate","organizationId","integrationId",content,"group",settings,image,"updatedAt")
        VALUES ('gamma',now(),'fixture-org','fixture-int','drain-fixture-gamma','gamma','{}','[]',now())''')
    workflow('start','gamma')
    until('provider accepted gamma',lambda:logs('provider').endswith('received gamma 1'))
    d('container','kill',roles['candidate'])
    assert (control/'open').exists()
    edge(True)  # Kernel closed the worker socket, with the old live permit still present.
    start_worker('interrupted',candidate)
    until('interrupted cold-start refusal',lambda:not inspect('interrupted')['State']['Running'],125)
    assert inspect('interrupted')['State']['ExitCode']!=0 and 'Unsettled previous worker' in logs('interrupted')
    edge(True)
    request_hold(control)
    assert logs('provider').splitlines()[-1]=='received gamma 1' and 'gamma|PUBLISHED|mock-gamma' not in db_rows()
    assert (control/'active').exists() and not workflow('history','gamma')['completed']
    mark('Crash after provider accepted gamma: unresolved claim retained, cold worker refused, no resend')

cpus=','.join(map(str,sorted(os.sched_getaffinity(0))[:2]))
try:
    run()
finally:
    verify_engine()
    for role in reversed(roles):
        row=inspect(role)
        if role in ('prior','candidate','interrupted','provider','gateway','temporal'):
            (attempt/(role+'.log')).write_text(d('logs','--tail','350',row['Id']))
        d('container','rm','-fv',row['Id'],limit=25)
    if net:
        n=json.loads(d('network','inspect',net))[0]
        assert n['Id']==net and n['Labels']['ep.drain.fixture']==name and not n.get('Containers')
        d('network','rm',net)
    assert not d('ps','-aq','--filter','label='+label) and not d('network','ls','-q','--filter','label='+label)
    mark('Owned fixture containers and bridge absent')
