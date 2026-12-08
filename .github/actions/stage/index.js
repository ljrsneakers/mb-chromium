const core = require('@actions/core');
const io = require('@actions/io');
const exec = require('@actions/exec');
const {DefaultArtifactClient} = require('@actions/artifact');
const glob = require('@actions/glob');
const fs = require('fs');

const ROOT = 'C:\\ungoogled-chromium-windows';

async function uploadWithRetry(artifact, name, files, rootDir, retentionDays) {
    for (let i = 0; i < 5; ++i) {
        try {
            await artifact.deleteArtifact(name);
        } catch (e) {
            // ignored
        }
        try {
            await artifact.uploadArtifact(name, files, rootDir, {retentionDays, compressionLevel: 0});
            return;
        } catch (e) {
            console.error(`Upload artifact failed: ${e}`);
            // Wait 10 seconds between the attempts
            await new Promise(r => setTimeout(r, 10000));
        }
    }
}

async function run() {
    process.on('SIGINT', function() {
    })
    const finished = core.getBooleanInput('finished', {required: true});
    const from_artifact = core.getBooleanInput('from_artifact', {required: true});
    const x86 = core.getBooleanInput('x86', {required: false})
    const arm = core.getBooleanInput('arm', {required: false})
    // mb: continue from the build-artifact of an earlier run (after fixing a patch)
    const resumeRunId = (core.getInput('resume_run_id', {required: false}) || '').trim();
    const token = core.getInput('token', {required: false});
    console.log(`finished: ${finished}, artifact: ${from_artifact}, resume_run_id: ${resumeRunId || '-'}`);
    if (finished) {
        core.setOutput('finished', true);
        return;
    }

    const artifact = new DefaultArtifactClient();
    const artifactName = x86 ? 'build-artifact-x86' : (arm ? 'build-artifact-arm' : 'build-artifact');

    if (from_artifact || resumeRunId) {
        let options = {};
        if (!from_artifact) {
            const [owner, repo] = process.env.GITHUB_REPOSITORY.split('/');
            options = {findBy: {token, workflowRunId: Number(resumeRunId),
                                repositoryOwner: owner, repositoryName: repo}};
        }
        const artifactInfo = await artifact.getArtifact(artifactName, options);
        await artifact.downloadArtifact(artifactInfo.artifact.id,
            {path: `${ROOT}\\build`, ...options});
        await exec.exec('7z', ['x', `${ROOT}\\build\\artifacts.zip`,
            `-o${ROOT}\\build`, '-y']);
        await io.rmRF(`${ROOT}\\build\\artifacts.zip`);
    }

    const args = ['build.py', '--ci', '-j', '2']
    if (x86)
        args.push('--x86')
    if (arm)
        args.push('--arm')
    await exec.exec('python', ['-m', 'pip', 'install', 'httplib2==0.22.0'], {
        cwd: ROOT,
        ignoreReturnCode: true
    });
    const retCode = await exec.exec('python', args, {
        cwd: ROOT,
        ignoreReturnCode: true
    });
    if (retCode === 0) {
        core.setOutput('finished', true);
        const globber = await glob.create(`${ROOT}\\build\\ungoogled-chromium*`,
            {matchDirectories: false});
        let packageList = await globber.glob();
        const finalArtifactName = x86 ? 'chromium-x86' : (arm ? 'chromium-arm' : 'chromium');
        await uploadWithRetry(artifact, finalArtifactName, packageList, `${ROOT}\\build`, 30);
    } else {
        let status = '';
        try {
            status = fs.readFileSync(`${ROOT}\\build\\mb_status`, 'utf8').trim();
        } catch (e) {
            // no status: timeout or an upstream step failed
        }
        await new Promise(r => setTimeout(r, 5000));
        await exec.exec('7z', ['a', '-tzip', `${ROOT}\\artifacts.zip`,
            `${ROOT}\\build\\src`, '-mx=3', '-mtc=on'], {ignoreReturnCode: true});
        await uploadWithRetry(artifact, artifactName, [`${ROOT}\\artifacts.zip`], ROOT, 5);
        core.setOutput('finished', false);
        if (status === 'compile-error') {
            // Progress is saved above; fix the patch, then dispatch again with
            // resume_run_id set to this run's id.
            core.setFailed(`Compile error. Resume with resume_run_id=${process.env.GITHUB_RUN_ID}`);
        }
    }
}

run().catch(err => core.setFailed(err.message));
