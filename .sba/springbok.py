"""SpringBok 固定版本入口（GameWarsServer v3）。"""
import argparse
import os
from pathlib import Path
import tempfile
import time
from contract import ROOT, Failure, atomic_result, load, require, validate
from cloudflare import Cloud, build, migrate, preflight, publish, verify, verify_public
from preservation import backup, objects, preserved


def execute(request, cloud_factory=Cloud, output_builder=build):
    checks = []
    mutated = False
    try:
        validate(request)
        if request['action'] in ('preview', 'destroy-preview'):
            raise Failure('GAMEWARS_PREVIEW_NOT_IMPLEMENTED')
        if request['action'] == 'verify':
            return 'succeeded', verify_public(request), None
        cloud = cloud_factory(request['configuration'])
        require(os.environ.get('SBA_EXECUTE') == '1', 'GAMEWARS_EXECUTION_NOT_AUTHORIZED')
        preflight(cloud, request)
        temp_root = Path(os.environ.get('RUNNER_TEMP', ROOT.parent.parent / 'linshi'))
        temp_root.mkdir(parents=True, exist_ok=True)
        directory = Path(tempfile.mkdtemp(prefix='gamewars-sba-', dir=temp_root))
        output = output_builder(directory)
        proof = None
        object_proof = None
        if request['action'] == 'update':
            object_proof = objects(cloud)
            mutated = True
            proof = backup(cloud, request, directory)
            checks.append({'id': 'backup-created', 'passed': True})
        mutated = True
        migrate(cloud, output)
        if proof is not None:
            preserved(cloud, proof)
            current_objects = objects(cloud)
            require(all(current_objects.get(key) == value for key, value in object_proof.items()),
                    'GAMEWARS_OBJECT_PRESERVATION_UNCONFIRMED')
            checks.append({'id': 'data-preserved', 'passed': True})
        publish(cloud, request, output)
        for attempt in range(12):
            try:
                checks.extend(verify(cloud, request))
                break
            except Exception:
                if attempt == 11:
                    raise
                time.sleep(5)
        return 'deployed-unverified', checks, None
    except Exception as error:
        code = str(error) if isinstance(error, Failure) else 'GAMEWARS_EXECUTION_UNCONFIRMED'
        return 'unknown' if mutated else 'failed', checks, code


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument('--request', required=True)
    parser.add_argument('--result', required=True)
    args = parser.parse_args()
    request = load(args.request)
    status, checks, code = execute(request)
    result = {key: request[key] for key in ('schemaVersion', 'taskId', 'action', 'sourceSha', 'applicationVersion')}
    result.update(status=status, checks=checks)
    if code:
        result['errorCode'] = code
    atomic_result(args.result, result)


if __name__ == '__main__':
    main()
