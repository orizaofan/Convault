"""A runner's directory and MCP task scope stay bound for the complete poll."""
import json
import os
from pathlib import Path
import subprocess
import pytest
from .test_agent_collaboration import setup, task
from .test_recorder import tool
from .test_lease_safety import helper


def test_bound_mcp_cannot_fall_back_to_another_workspace(client,anon):
    token, aid, sid, cid, h, grant = setup(client)
    personal = token['conversations'][0]['id']
    personal_wid = task(client,personal,token['id'])
    shared_wid = task(client,cid,grant['token_id'],h)
    sid2 = client.post('/api/spaces',json={'name':'Other space'}).json()['id']
    h2 = {'X-Convault-Space':str(sid2)}
    cid2 = client.post('/api/conversations',headers=h2,json={'title':'Other thread'}).json()['id']
    grant2 = client.post(f'/api/spaces/{sid2}/participants',json={'agent_id':aid}).json()
    other_wid = task(client,cid2,grant2['token_id'],h2)
    assert {w['work_item_id'] for w in tool(anon,token,'list_my_work')['items']} == {personal_wid,shared_wid,other_wid}
    anon.headers['X-Convault-Workspace'] = 'personal'
    assert [w['work_item_id'] for w in tool(anon,token,'list_my_work')['items']] == [personal_wid]
    assert 'error' in tool(anon,token,'claim_work_item',work_item_id=shared_wid,idempotency_key='wrong-personal')
    anon.headers['X-Convault-Workspace'] = f'space_{sid}'
    assert [w['work_item_id'] for w in tool(anon,token,'list_my_work')['items']] == [shared_wid]
    assert 'error' in tool(anon,token,'claim_work_item',work_item_id=other_wid,idempotency_key='wrong-resource')
    assert 'error' in tool(anon,token,'list_my_work',space_id=sid2)
    assert 'error' in tool(anon,token,'append_message',conversation_id=personal,text='wrong directory',idempotency_key='wrong-directory')
    # Another poll consumed the preflight task. This poll stays in its now-empty space.
    assert client.post(f'/api/work-items/{shared_wid}/cancel',headers=h,json={}).status_code == 200
    assert tool(anon,token,'list_my_work')['items'] == []
    anon.headers['X-Convault-Workspace'] = 'space_0'
    assert 'error' in tool(anon,token,'list_my_work')
    anon.headers.pop('X-Convault-Workspace')
    assert {w['work_item_id'] for w in tool(anon,token,'list_my_work')['items']} == {personal_wid,other_wid}


def test_helper_sends_poll_binding_on_every_mcp_request(helper,monkeypatch):
    requests=[]
    class Response:
        headers={'Content-Type':'application/json'}
        def __enter__(self):return self
        def __exit__(self,*args):pass
        def read(self):return b'{"jsonrpc":"2.0","id":1,"result":{}}'
    def send(req,**kwargs):
        requests.append(req)
        return Response()
    monkeypatch.setenv('CONVAULT_WORKSPACE_KEY','space_12')
    monkeypatch.setattr(helper._OPENER,'open',send)
    helper.MCPClient('http://example.invalid','test-only').request('tools/call',{})
    assert requests[0].get_header('X-convault-workspace') == 'space_12'
    monkeypatch.setenv('CONVAULT_WORKSPACE_KEY','../another')
    with pytest.raises(helper.HelperError):helper.MCPClient('http://example.invalid','test-only').request('tools/call',{})
    assert len(requests)==1


@pytest.mark.parametrize('key,code',[('space_12',0),('personal',0),('',1),('bad/key',0)])
def test_runner_binds_directory_prompt_and_client_or_stops(tmp_path,key,code):
    runner=Path(__file__).resolve().parents[2]/'agent/executor/convault-executor-run'
    lib=tmp_path/'lib';lib.mkdir();state=tmp_path/'state';state.mkdir()
    (lib/'convault_workspace.py').write_text(f'''import sys
if sys.argv[1]=='has-work':
 print({key!r})
 sys.exit({code})
''')
    prompt=runner.with_name('executor-prompt.txt').read_text()
    (lib/'executor-prompt.txt').write_text(prompt)
    token=tmp_path/'token';token.write_text('test-only')
    binpath=tmp_path/'bin';binpath.mkdir()
    capture=tmp_path/'captured.json'
    codex=binpath/'codex';codex.write_text('''#!/usr/bin/env python3
import json,os,sys
from pathlib import Path
Path(os.environ['CAPTURE']).write_text(json.dumps({'cwd':os.getcwd(),'workspace':os.environ.get('CONVAULT_WORKSPACE_KEY'),'args':sys.argv[1:],'prompt':sys.stdin.read()}))
''');codex.chmod(0o755)
    env={**os.environ,'PATH':str(binpath)+os.pathsep+os.environ['PATH'],'CONVAULT_EXECUTOR_LIB':str(lib),'STATE_DIRECTORY':str(state),
         'CONVAULT_TOKEN_FILE':str(token),'CONVAULT_URL':'http://example.invalid','AGENT':'codex','CAPTURE':str(capture)}
    result=subprocess.run(['bash',str(runner)],env=env,capture_output=True,text=True,timeout=20)
    if code or key=='bad/key':
        assert result.returncode==75,result.stderr
        assert not capture.exists()
    else:
        assert result.returncode==0,result.stderr
        got=json.loads(capture.read_text())
        assert got['workspace']==key
        assert got['cwd']==str(state/('spaces/'+key if key.startswith('space_') else 'work'))
        assert any('X-Convault-Workspace' in a and key in a for a in got['args'])
        assert 'Only process that workspace' in got['prompt']
