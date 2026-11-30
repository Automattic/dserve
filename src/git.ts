import { execFile } from 'child_process';
import { mkdir, rm } from 'fs/promises';
import path from 'path';
import { promisify } from 'util';

const execFileAsync = promisify( execFile );
const GIT_MAX_BUFFER = 10 * 1024 * 1024;
const gitEnv = {
	...process.env,
	GIT_TERMINAL_PROMPT: '0',
};

type GitCommandOptions = {
	cwd?: string;
};

async function isGitRepo( repoDir: string ) {
	try {
		await runGit( [ 'rev-parse', '--git-dir' ], { cwd: repoDir } );
		return true;
	} catch {
		return false;
	}
}

async function runGit(
	args: string[],
	options: GitCommandOptions = {}
): Promise< { stdout: string; stderr: string } > {
	try {
		return await execFileAsync( 'git', args, {
			cwd: options.cwd,
			env: gitEnv,
			maxBuffer: GIT_MAX_BUFFER,
		} );
	} catch ( err ) {
		err.message = `git ${ args.join( ' ' ) } failed: ${ err.message }`;
		throw err;
	}
}

export async function ensureRepoCloned( remoteUrl: string, repoDir: string ) {
	await mkdir( path.dirname( repoDir ), { recursive: true } );
	if ( await isGitRepo( repoDir ) ) {
		return;
	}

	await rm( repoDir, { recursive: true, force: true } );

	await runGit( [ 'clone', '--no-checkout', remoteUrl, repoDir ] );
}

export async function cloneRepo( sourceDir: string, repoDir: string ) {
	await runGit( [ 'clone', '--no-checkout', sourceDir, repoDir ] );
}

export async function fetchRemoteBranches( repoDir: string, remote = 'origin' ) {
	await runGit( [ 'fetch', '--prune', remote ], { cwd: repoDir } );
}

export function parseRemoteBranchRefs( refs: string ) {
	return new Map(
		refs
			.split( '\n' )
			.map( line => line.trim() )
			.filter( Boolean )
			.map( line => line.split( '\t' ) as [ string, string ] )
			.filter( ( [ refName ] ) => refName.startsWith( 'origin/' ) && refName !== 'origin/HEAD' )
			.map(
				( [ refName, commitHash ] ) =>
					[ refName.replace( 'origin/', '' ), commitHash ] as [ string, string ]
			)
	);
}

export async function listRemoteBranches( repoDir: string ) {
	const { stdout } = await runGit(
		[
			'for-each-ref',
			'--format=%(refname:short)\t%(objectname)',
			'refs/remotes/origin',
		],
		{ cwd: repoDir }
	);

	return parseRemoteBranchRefs( stdout );
}

export async function hasCommit( repoDir: string, commitHash: string ) {
	try {
		await runGit( [ 'cat-file', '-e', `${ commitHash }^{commit}` ], { cwd: repoDir } );
		return true;
	} catch {
		return false;
	}
}

// Committer time of `commitHash`, in milliseconds.
export async function getCommitTime( repoDir: string, commitHash: string ) {
	const { stdout } = await runGit( [ 'show', '-s', '--format=%ct', commitHash ], { cwd: repoDir } );
	const seconds = Number.parseInt( stdout, 10 );
	if ( Number.isNaN( seconds ) ) {
		throw new Error( `Unexpected commit time for ${ commitHash }: ${ stdout }` );
	}

	return seconds * 1000;
}

const TRUNK_REF = 'origin/trunk';
// `git merge-base --is-ancestor` exit code when the commit is not an ancestor.
const NOT_ANCESTOR_EXIT_CODE = 1;

// Trunk first-parent commit landed at or before `time` (ms), or undefined. First-parent commits are the merges into trunk.
export async function getTrunkCommitBefore( repoDir: string, time: number ) {
	const { stdout } = await runGit(
		[ 'rev-list', '-1', '--first-parent', `--before=@${ Math.floor( time / 1000 ) }`, TRUNK_REF ],
		{ cwd: repoDir }
	);

	return stdout.trim() || undefined;
}

export async function isAncestor( repoDir: string, ancestor: string, commitHash: string ) {
	try {
		await runGit( [ 'merge-base', '--is-ancestor', ancestor, commitHash ], { cwd: repoDir } );
		return true;
	} catch ( err ) {
		if ( err.code === NOT_ANCESTOR_EXIT_CODE ) {
			return false;
		}
		throw err;
	}
}

export async function checkoutCommit( repoDir: string, commitHash: string ) {
	await runGit(
		[ '-c', 'advice.detachedHead=false', 'checkout', '--force', '--detach', commitHash ],
		{ cwd: repoDir }
	);
}

export async function gcRepo( repoDir: string ) {
	await runGit( [ 'gc' ], { cwd: repoDir } );
}
