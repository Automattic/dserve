import { Mock, vi } from 'vitest';

const ONE_HOUR_IN_MS = 60 * 60 * 1000;

/**
 * In-memory stand-in for `src/git`: `origin` branch heads, the commits the clone holds,
 * commit times, and trunk history. `fetchRemoteBranches` copies `origin` into the clone, like `git fetch`.
 */
export type FakeGit = {
	origin: Map< string, string >;
	clone: Set< string >;
	commitTimes: Map< string, number >;
	// Trunk first-parent history, oldest first.
	trunk: { sha: string; time: number }[];
	// The trunk commit each pushed commit is based on.
	bases: Map< string, string >;
	fetches: number;
	// Runs as `gcRepo`; replace it to hold a gc open.
	gc: () => Promise< void >;
	cloneRepo: Mock;
	// Set to make listing branches fail.
	listError?: Error;
	// Set to make finding the trunk base fail.
	trunkError?: Error;
	// Set to hold ancestry checks open until it resolves.
	holdAncestry?: Promise< void >;
	// Set to hold fetches open until it resolves; they fetch what `origin` held when they started.
	holdFetch?: Promise< void >;
	// Pushes `sha`, committed `hoursAgo` on top of trunk commit `base` (default: latest), as the head of `branch` on `origin`.
	push: ( branch: string, sha: string, hoursAgo?: number, base?: string ) => void;
	// Lands `sha` on trunk `hoursAgo`.
	landOnTrunk: ( sha: string, hoursAgo: number ) => void;
};

export function mockGit(): FakeGit {
	const latestTrunk = () =>
		git.trunk.length ? git.trunk[ git.trunk.length - 1 ].sha : undefined;
	const git: FakeGit = {
		origin: new Map(),
		clone: new Set(),
		commitTimes: new Map(),
		trunk: [],
		bases: new Map(),
		fetches: 0,
		gc: async () => undefined,
		cloneRepo: vi.fn( async () => undefined ),
		push: ( branch, sha, hoursAgo = 1, base = latestTrunk() ) => {
			git.origin.set( branch, sha );
			git.commitTimes.set( sha, Date.now() - hoursAgo * ONE_HOUR_IN_MS );
			git.bases.set( sha, base );
		},
		landOnTrunk: ( sha, hoursAgo ) => {
			git.trunk.push( { sha, time: Date.now() - hoursAgo * ONE_HOUR_IN_MS } );
			git.clone.add( sha );
		},
	};
	const trunkIndex = ( sha: string ) => git.trunk.findIndex( commit => commit.sha === sha );
	let fetched = new Map< string, string >();
	// Like git, takes a remote-tracking ref (`origin/<branch>`) for the commit it points to.
	const resolve = ( ref: string ) => fetched.get( ref.replace( /^origin\//, '' ) ) || ref;

	vi.doMock( '../src/git', () => ( {
		ensureRepoCloned: vi.fn( async () => undefined ),
		gcRepo: vi.fn( () => git.gc() ),
		cloneRepo: git.cloneRepo,
		checkoutCommit: vi.fn( async () => undefined ),
		fetchRemoteBranches: vi.fn( async () => {
			git.fetches++;
			const pushed = new Map( git.origin );
			await git.holdFetch;
			fetched = pushed;
			pushed.forEach( sha => git.clone.add( sha ) );
		} ),
		listRemoteBranches: vi.fn( async () => {
			if ( git.listError ) {
				throw git.listError;
			}
			return new Map( fetched );
		} ),
		hasCommit: vi.fn( async ( _repoDir: string, ref: string ) => git.clone.has( resolve( ref ) ) ),
		getCommitTime: vi.fn( async ( _repoDir: string, ref: string ) => {
			const sha = resolve( ref );
			if ( ! git.clone.has( sha ) ) {
				throw new Error( `unknown commit ${ sha }` );
			}
			return git.commitTimes.get( sha );
		} ),
		getTrunkCommitBefore: vi.fn( async ( _repoDir: string, time: number ) => {
			if ( git.trunkError ) {
				throw git.trunkError;
			}
			const landed = git.trunk.filter( commit => commit.time <= time );
			return landed.length ? landed[ landed.length - 1 ].sha : undefined;
		} ),
		isAncestor: vi.fn( async ( _repoDir: string, ancestor: string, ref: string ) => {
			const sha = resolve( ref );
			if ( ! git.clone.has( sha ) || trunkIndex( ancestor ) < 0 ) {
				throw new Error( `unknown commit ${ sha }` );
			}
			const hold = git.holdAncestry;
			const base = trunkIndex( sha ) >= 0 ? sha : git.bases.get( sha );
			const result = base !== undefined && trunkIndex( ancestor ) <= trunkIndex( base );
			await hold;
			return result;
		} ),
	} ) );
	// `refreshRemoteBranches` checks the clone exists on disk.
	vi.doMock( '../src/file-utils', () => ( {
		pathExists: vi.fn( async ( path: string ) => path.endsWith( 'wp-calypso' ) ),
	} ) );

	return git;
}
