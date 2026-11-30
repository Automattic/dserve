import { execFileSync } from 'child_process';
import { mkdtempSync, rmSync } from 'fs';
import os from 'os';
import path from 'path';
import { describe, expect, test } from 'vitest';

import { getCommitTime, getTrunkCommitBefore, isAncestor, parseRemoteBranchRefs } from '../src/git';

const COMMITTER_EPOCH = 1700000000;

describe( 'git', () => {
	describe( 'parseRemoteBranchRefs', () => {
		test( 'keeps origin branches and skips origin HEAD', () => {
			expect(
				parseRemoteBranchRefs(
					[
						'origin/HEAD\t1111111',
						'origin/trunk\t2222222',
						'origin/add/feature\t3333333',
					].join( '\n' )
				)
			).toEqual(
				new Map( [
					[ 'trunk', '2222222' ],
					[ 'add/feature', '3333333' ],
				] )
			);
		} );
	} );

	describe( 'getCommitTime', () => {
		test( 'returns the committer time in milliseconds, not the author time', async () => {
			const repoDir = mkdtempSync( path.join( os.tmpdir(), 'dserve-git-test-' ) );
			try {
				const git = ( ...args: string[] ) =>
					execFileSync( 'git', args, {
						cwd: repoDir,
						encoding: 'utf8',
						env: {
							...process.env,
							GIT_AUTHOR_NAME: 'a',
							GIT_AUTHOR_EMAIL: 'a@example.com',
							GIT_AUTHOR_DATE: '@1000000000 +0000',
							GIT_COMMITTER_NAME: 'c',
							GIT_COMMITTER_EMAIL: 'c@example.com',
							GIT_COMMITTER_DATE: `@${ COMMITTER_EPOCH } +0000`,
						},
					} ).trim();
				git( 'init', '-q' );
				git( 'commit', '-q', '--allow-empty', '-m', 'commit' );

				expect( await getCommitTime( repoDir, git( 'rev-parse', 'HEAD' ) ) ).toBe(
					COMMITTER_EPOCH * 1000
				);
			} finally {
				rmSync( repoDir, { recursive: true, force: true } );
			}
		} );
	} );

	describe( 'trunk base', () => {
		// Trunk: A (t=1000) - B (2000) - M (4000, merges side commit S, committed at 3500), offsets from COMMITTER_EPOCH.
		// git reads small epochs as other date formats.
		// Feature branches off A.
		function withRepo(
			run: ( shas: Record< string, string >, repoDir: string ) => Promise< void >
		) {
			const repoDir = mkdtempSync( path.join( os.tmpdir(), 'dserve-git-test-' ) );
			const git = ( time: number, ...args: string[] ) =>
				execFileSync( 'git', args, {
					cwd: repoDir,
					encoding: 'utf8',
					env: {
						...process.env,
						GIT_AUTHOR_NAME: 'a',
						GIT_AUTHOR_EMAIL: 'a@example.com',
						GIT_AUTHOR_DATE: `@${ COMMITTER_EPOCH + time } +0000`,
						GIT_COMMITTER_NAME: 'c',
						GIT_COMMITTER_EMAIL: 'c@example.com',
						GIT_COMMITTER_DATE: `@${ COMMITTER_EPOCH + time } +0000`,
					},
				} ).trim();
			const commit = ( time: number, message: string ) => {
				git( time, 'commit', '-q', '--allow-empty', '-m', message );
				return git( time, 'rev-parse', 'HEAD' );
			};

			git( 0, 'init', '-q', '-b', 'main' );
			const A = commit( 1000, 'A' );
			const B = commit( 2000, 'B' );
			git( 0, 'checkout', '-q', '-b', 'side', A );
			const S = commit( 3500, 'S' );
			git( 0, 'checkout', '-q', 'main' );
			git( 4000, 'merge', '-q', '--no-ff', '-m', 'M', 'side' );
			const M = git( 0, 'rev-parse', 'HEAD' );
			git( 0, 'update-ref', 'refs/remotes/origin/trunk', M );
			git( 0, 'checkout', '-q', '-b', 'feature', A );
			const F = commit( 5000, 'F' );

			return run( { A, B, S, M, F }, repoDir ).finally( () =>
				rmSync( repoDir, { recursive: true, force: true } )
			);
		}

		test.each( [
			[ 'the trunk commit landed by then', 2500, 'B' ],
			// S was committed at 3500 but landed on trunk with M at 4000.
			[ 'only commits landed on trunk', 3600, 'B' ],
			[ 'nothing before trunk began', 500, undefined ],
		] )( 'getTrunkCommitBefore finds %s', ( _name, seconds, expected ) =>
			withRepo( async ( shas, repoDir ) => {
				expect( await getTrunkCommitBefore( repoDir, ( COMMITTER_EPOCH + seconds ) * 1000 ) ).toBe(
					expected && shas[ expected ]
				);
			} )
		);

		test.each( [ [ 'A', 'F', true ], [ 'B', 'F', false ] ] )(
			'isAncestor( %s, %s ) is %s',
			( ancestor, sha, expected ) =>
				withRepo( async ( shas, repoDir ) => {
					expect( await isAncestor( repoDir, shas[ ancestor ], shas[ sha ] ) ).toBe( expected );
				} )
		);

		test( 'isAncestor throws on an unknown commit', () =>
			withRepo( async ( shas, repoDir ) => {
				await expect(
					isAncestor( repoDir, shas.A, '4444444444444444444444444444444444444444' )
				).rejects.toThrow( /merge-base --is-ancestor/ );
			} ) );
	} );
} );
