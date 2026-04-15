import httpProxy from 'http-proxy';
import Docker, { ImageInfo } from 'dockerode';
import http from 'http';
import https from 'https';
import getPort from 'get-port';
import path from 'path';
import fetch from 'node-fetch';
import { ContainerInfo } from 'dockerode';

import { config, envContainerConfig } from './config';
import { l } from './logger';
import { pendingHashes } from './builder';
import { pollUntilHealthy } from './health';
import {
	ensureRepoCloned,
	fetchRemoteBranches,
	gcRepo,
	getCommitTime,
	getTrunkCommitBefore,
	hasCommit,
	isAncestor,
	listRemoteBranches,
} from './git';

import { CONTAINER_EXPIRY_TIME, IMAGE_GRACE_PERIOD, ONE_HOUR, ONE_SECOND } from './constants';
import { increment, timing } from './stats';
import { ContainerError, ImageError } from './error';
import { pathExists } from './file-utils';

type APIState = {
	accesses: Map< ContainerName, number >;
	branchHashes: Map< CommitHash, BranchName >;
	containers: Map< string, Docker.ContainerInfo >;
	healthyContainers: Set< string >;
	probingContainers: Set< string >;
	localImages: Map< ImageName, Docker.ImageInfo >;
	pullingImages: Map< ImageName, Promise< DockerodeStream > >;
	remoteBranches: Map< BranchName, CommitHash >;
	startingContainers: Map< CommitHash, Promise< ContainerInfo > >;
	trunkBase?: CommitHash;
};

export const state: APIState = {
	accesses: new Map(),
	branchHashes: new Map(),
	containers: new Map(),
	healthyContainers: new Set(),
	probingContainers: new Set(),
	localImages: new Map(),
	pullingImages: new Map(),
	remoteBranches: new Map(),
	startingContainers: new Map(),
};

export const docker = new Docker();

// `<registry>/calypso/app:commit-<sha>`, the tag CI pushes for each commit.
const COMMIT_TAG_PATTERN = /^(?<repo>.+):(?<tag>commit-(?<sha>[0-9a-f]{40}))$/;
// Env var holding the commit an image was built from, set by wp-calypso's Dockerfile.
const COMMIT_SHA_ENV = 'COMMIT_SHA';
export const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/;
// Committer clock skew allowed; a later date would keep a head servable past the max commit age.
const MAX_CLOCK_SKEW = ONE_HOUR;
const CALYPSO_DIR = path.join( __dirname, '../repos', 'wp-calypso' );

type ImageDetails = { commit?: CommitHash; createdAt: number };
// Keyed by commit SHA / image Id: both values never change.
const commitTimes: Map< CommitHash, number > = new Map();
const imageDetails: Map< string, ImageDetails > = new Map();
// Whether each commit includes `trunkBase`; cleared when it moves.
const includesTrunkBase: Map< CommitHash, boolean > = new Map();
let includesTrunkBaseOf: CommitHash;

// What a full SHA missing from the clone triggers: a fetch, as it can be a head pushed since the last one, or a refusal.
export enum OnMissingCommit {
	Fetch,
	Refuse,
}

type DockerBuildBackend = 'buildkit' | 'classic' | 'unknown';
type DockerDiagnostics = {
	endpoint: string;
	serverVersion: string;
	apiVersion: string;
	minApiVersion: string;
	os: string;
	arch: string;
	kernelVersion: string;
	platform?: string;
	driver?: string;
	operatingSystem?: string;
	osType?: string;
	builderVersionHeader: string | null;
	buildBackend: DockerBuildBackend;
	buildBackendSource: string;
	experimental?: string;
};
type DockerModemLike = {
	socketPath?: string;
	host?: string;
	port?: string | number;
	protocol?: string;
	version?: string;
	headers?: Record< string, string >;
	key?: string | string[] | Buffer | Buffer[];
	cert?: string | string[] | Buffer | Buffer[];
	ca?: string | string[] | Buffer | Buffer[];
};

// types
export type NotFound = Error;
export type CommitHash = string;
export type BranchName = string;
export type PortNumber = number;
export type ImageStatus = 'NoImage' | 'Inactive' | PortNumber;
export type RunEnv = string;
export type DockerRepository = string;
export type ImageName = string;
export type ContainerName = string;
export type DockerodeStream = any;
export type ContainerSearchOptions = {
	image?: ImageName;
	env?: RunEnv;
	status?: string;
	id?: string;
	name?: string;
	sanitizedName?: string;
};

function normalizeHeaderValue( headerValue: string | string[] | undefined ): string | null {
	if ( Array.isArray( headerValue ) ) {
		return headerValue[ 0 ] || null;
	}

	return headerValue || null;
}

export function getBuildBackendFromBuilderVersion(
	builderVersionHeader: string | null
): DockerBuildBackend {
	switch ( builderVersionHeader ) {
		case '2':
			return 'buildkit';
		case '1':
			return 'classic';
		default:
			return 'unknown';
	}
}

function getDockerEndpoint(): string {
	const modem = docker.modem as DockerModemLike;
	if ( modem.socketPath ) {
		return `unix://${ modem.socketPath }`;
	}

	if ( modem.protocol === 'ssh' ) {
		return `ssh://${ modem.host || 'docker' }${ modem.port ? `:${ modem.port }` : '' }`;
	}

	const protocol = modem.protocol || 'http';
	const host = modem.host || 'localhost';
	const port = modem.port ? `:${ modem.port }` : '';
	return `${ protocol }://${ host }${ port }`;
}

async function getBuilderVersionHeader(): Promise< string | null > {
	const modem = docker.modem as DockerModemLike;
	if ( modem.protocol === 'ssh' ) {
		return null;
	}

	const requestPath = modem.version ? `/${ modem.version }/_ping` : '/_ping';
	const headers = { ...( modem.headers || {} ) };
	const requestOptions: any = {
		method: 'GET',
		path: requestPath,
		headers,
	};

	if ( modem.socketPath ) {
		requestOptions.socketPath = modem.socketPath;
	} else {
		requestOptions.hostname = modem.host || 'localhost';
		requestOptions.port = modem.port;
		requestOptions.key = modem.key;
		requestOptions.cert = modem.cert;
		requestOptions.ca = modem.ca;
	}

	const requestModule = modem.protocol === 'https' ? https : http;

	return new Promise( ( resolve, reject ) => {
		const req = requestModule.request( requestOptions, res => {
			res.resume();
			res.on( 'end', () => {
				resolve( normalizeHeaderValue( res.headers[ 'builder-version' ] ) );
			} );
		} );

		req.on( 'error', reject );
		req.end();
	} );
}

export async function getDockerDiagnostics(): Promise< DockerDiagnostics > {
	const [ version, info, builderVersionHeader ] = await Promise.all( [
		docker.version(),
		docker.info(),
		getBuilderVersionHeader(),
	] );
	const engineComponent = Array.isArray( version.Components )
		? version.Components.find( component => component.Name === 'Engine' )
		: null;

	return {
		endpoint: getDockerEndpoint(),
		serverVersion: version.Version,
		apiVersion: version.ApiVersion,
		minApiVersion: version.MinAPIVersion,
		os: version.Os,
		arch: version.Arch,
		kernelVersion: version.KernelVersion,
		platform: version.Platform && version.Platform.Name,
		driver: info.Driver,
		operatingSystem: info.OperatingSystem,
		osType: info.OSType,
		builderVersionHeader,
		buildBackend: getBuildBackendFromBuilderVersion( builderVersionHeader ),
		buildBackendSource: builderVersionHeader
			? 'daemon Builder-Version header from /_ping'
			: 'daemon did not return Builder-Version header',
		experimental: engineComponent && engineComponent.Details
			? engineComponent.Details.Experimental
			: undefined,
	};
}

export const getImageName = ( hash: CommitHash ) => `${ config.build.tagPrefix }:${ hash }`;
export const extractCommitFromImage = ( imageName: string ): CommitHash => {
	const [ prefix, sha ] = imageName.split( ':' );
	if ( prefix !== config.build.tagPrefix ) {
		return null;
	}
	return sha;
};

export const extractEnvironmentFromImage = ( image: ContainerInfo ): RunEnv => {
	return image.Labels.calypsoEnvironment || undefined;
};

/**
 * Polls the local Docker daemon to fetch an updated list of images
 *
 * It saves them in the Map `stcate.localImages`, indexed by tag name. If an image has more than
 * one tag it will appear multiple times in the map.
 */
export async function refreshLocalImages() {
	const images = await docker.listImages();
	state.localImages = new Map(
		images.reduce(
			( acc, image ) => [
				...acc,
				...( image.RepoTags || [] ).map( tag => [ tag, image ] as [ ImageName, ImageInfo ] ),
			],
			[]
		)
	);
}

/**
 * Returns the list of images built by dserve
 */
export function getLocalImages() {
	return new Map(
		Array.from( state.localImages.entries() ).filter( ( [ imageName ] ) =>
			imageName.startsWith( config.build.tagPrefix )
		)
	);
}

/**
 * Returns the list of all images
 */
export function getAllImages() {
	return state.localImages;
}

export function getAllContainers() {
	return state.containers;
}

export function isValidImage( imageInfo: ImageInfo ) {
	if ( ! imageInfo.Labels ) return false;

	for ( const [ label, value ] of Object.entries( config.allowedLabels ) ) {
		if ( imageInfo.Labels[ label ] !== value ) return false;
	}
	return true;
}

/**
 * Tags a local image built from the commit in `imageName` (`<repo>:commit-<sha>`) as `imageName`.
 *
 * The registry drops `commit-<sha>` tags within hours, while the same image often stays on disk
 * under another tag (e.g. `<repo>:build-208013`). Calypso images carry `COMMIT_SHA=<sha>` in their
 * env, so the newest valid image of the same repo with that env gets the tag back.
 * Returns the tagged image, or undefined when `imageName` is not a commit tag or nothing matches.
 */
export async function tagLocalCommitImage(
	imageName: ImageName
): Promise< ImageInfo | undefined > {
	const match = imageName.match( COMMIT_TAG_PATTERN );
	if ( ! match ) {
		return undefined;
	}

	const { repo, tag, sha } = match.groups;
	// One entry per image: the same image can be listed under several tags.
	const imagesById = new Map(
		Array.from( state.localImages.entries() )
			.filter( ( [ name, image ] ) => name.startsWith( `${ repo }:` ) && isValidImage( image ) )
			.map( ( [ , image ] ) => [ image.Id, image ] as const )
	);
	const candidates = Array.from( imagesById.values() ).sort( ( a, b ) => b.Created - a.Created );

	// Newest first, so the first match is the newest image built from the commit.
	for ( const candidate of candidates ) {
		const image = docker.getImage( candidate.Id );
		const { Config } = await image.inspect();
		if ( ! ( Config.Env || [] ).includes( `${ COMMIT_SHA_ENV }=${ sha }` ) ) {
			continue;
		}

		l.info( { imageName, imageId: candidate.Id }, 'Tagging local image built from commit' );
		await image.tag( { repo, tag } );
		await refreshLocalImages();
		return getAllImages().get( imageName );
	}

	return undefined;
}

export async function hasHashLocally( hash: CommitHash ): Promise< boolean > {
	return getLocalImages().has( getImageName( hash ) );
}

export async function deleteImage( hash: CommitHash ) {
	l.info( { commitHash: hash }, 'attempting to remove image for hash' );

	const runningContainer = state.containers.get( getImageName( hash ) );
	if ( runningContainer ) {
		await docker.getContainer( runningContainer.Id ).stop();
	}

	let img;
	try {
		img = docker.getImage( getImageName( hash ) );
		if ( ! img ) {
			l.info(
				{ commitHash: hash },
				'did not have an image locally with name' + getImageName( hash )
			);
			return;
		}
	} catch ( err ) {
		l.info(
			{ commitHash: hash, err },
			'error trying to find image locally with name' + getImageName( hash )
		);
		return;
	}

	try {
		await img.remove( { force: true } );
		l.info( { commitHash: hash }, 'succesfully removed image' );
	} catch ( err ) {
		l.error( { err, commitHash: hash }, 'failed to remove image' );
	}
}
function firePollLoop(
	containerId: string,
	commitHash: CommitHash,
	port: number
): Promise< void > {
	state.probingContainers.add( containerId );
	increment( 'health.probe.started' );

	const cleanup = () => {
		state.probingContainers.delete( containerId );
	};

	return pollUntilHealthy( {
		port,
		fetchImpl: fetch as any,
		healthPath: config.build.healthPath,
		intervalMs: config.build.healthProbeIntervalMs,
		ceilingMs: config.build.healthProbeCeilingMs,
		probeTimeoutMs: 1000,
		shouldAbort: () => ! state.containers.has( containerId ),
	} )
		.then(
			outcome => {
				cleanup();
				if ( outcome === 'healthy' ) {
					increment( 'health.probe.healthy' );
					l.info( { containerId, commitHash, freePort: port }, 'Container reported healthy' );
					markContainerHealthy( containerId );
				} else if ( outcome === 'ceiling-exceeded' ) {
					increment( 'health.probe.fail_open' );
					l.warn(
						{ containerId, commitHash, freePort: port },
						'Container /health did not return 200 before ceiling; failing open'
					);
					markContainerHealthy( containerId );
				} else {
					increment( 'health.probe.aborted' );
					l.info(
						{ containerId, commitHash, freePort: port },
						'Health probe aborted (container disappeared)'
					);
				}
			},
			err => {
				cleanup();
				increment( 'health.probe.error' );
				l.error(
					{ err, containerId, commitHash, freePort: port },
					'Unexpected error in health probe loop'
				);
			}
		)
		// Belt-and-suspenders: the .then handlers above catch both branches, so
		// this chain is always fulfilled today. The terminal .catch guards against
		// a future edit that reintroduces a throw inside a handler — otherwise
		// every fire-and-forget caller would produce an unhandled rejection.
		.catch( () => {} );
}

export function ensureHealthProbeFor( container: ContainerInfo ): Promise< void > {
	const containerId = container.Id;

	if ( state.healthyContainers.has( containerId ) ) return Promise.resolve();
	if ( state.probingContainers.has( containerId ) ) return Promise.resolve();

	const commitHash = extractCommitFromImage( container.Image );
	if ( ! commitHash ) return Promise.resolve();

	const port = container.Ports && container.Ports[ 0 ] && container.Ports[ 0 ].PublicPort;
	if ( ! port ) return Promise.resolve();

	return firePollLoop( containerId, commitHash, port );
}

export async function startContainer( commitHash: CommitHash, env: RunEnv ) {
	//l.info( { commitHash }, `Request to start a container for ${ commitHash }` );
	const image = getImageName( commitHash );
	const containerId = `${ env }:${ image }`;

	// do we have an existing container?
	const existingContainer = getRunningContainerForHash( commitHash, env );
	if ( existingContainer ) {
		l.info(
			{ commitHash, containerId: existingContainer.Id },
			`Found a running container for ${ commitHash }`
		);
		return Promise.resolve( existingContainer );
	}

	// are we starting one already?
	if ( state.startingContainers.has( containerId ) ) {
		//l.info( { commitHash }, `Already starting a container for ${ commitHash }` );
		return state.startingContainers.get( containerId );
	}

	async function start(
		image: string,
		commitHash: CommitHash,
		env: RunEnv
	): Promise< ContainerInfo > {
		// ok, try to start one
		let freePort: number;
		try {
			freePort = await getPort();
		} catch ( err ) {
			l.error(
				{ err, image, commitHash },
				`Error while attempting to find a free port for ${ image }`
			);
			throw err;
		}

		const exposedPort = `${ config.build.exposedPort }/tcp`;
		const dockerPromise = new Promise( ( resolve, reject ) => {
			let runError: any;
			const containerCreateOptions = config.build.containerCreateOptions || {};

			l.info( { image, commitHash }, `Starting a container for ${ commitHash }` );

			docker.run(
				image,
				[],
				process.stdout,
				{
					...containerCreateOptions,
					...envContainerConfig( env ),
					ExposedPorts: { [ exposedPort ]: {} },
					HostConfig: {
						...( containerCreateOptions.HostConfig || {} ),
						PortBindings: { [ exposedPort ]: [ { HostPort: freePort.toString() } ] },
					},
					Tty: false,
					Labels: {
						calypsoEnvironment: env,
					},
				},
				err => {
					runError = err;
				}
			);

			// run will never callback for calypso when things work as intended.
			// wait 5 seconds. If we don't see an error by then, assume run worked and resolve
			setTimeout( () => {
				if ( runError ) {
					reject( { error: runError, freePort } );
				} else {
					resolve( { freePort } );
				}
			}, 5000 );
		} );
		return dockerPromise.then(
			( { success, freePort } ) => {
				l.info(
					{ image, freePort, commitHash },
					`Successfully started container for ${ image } on ${ freePort }`
				);
				return refreshContainers().then( () => {
					const container = getRunningContainerForHash( commitHash, env );
					if ( container ) {
						ensureHealthProbeFor( container );
					}
					return container;
				} );
			},
			( { error, freePort } ) => {
				l.error(
					{ image, freePort, error, commitHash },
					`Failed starting container for ${ image } on ${ freePort }`
				);
				throw error;
			}
		);
	}

	const startPromise = start( image, commitHash, env );

	state.startingContainers.set( containerId, startPromise );
	startPromise.then(
		s => {
			state.startingContainers.delete( containerId );
			return s;
		},
		err => {
			state.startingContainers.delete( containerId );
			throw err;
		}
	);
	return startPromise;
}

export async function refreshContainers() {
	const containers = await docker.listContainers( { all: true } );
	state.containers = new Map(
		containers.map( container => [ container.Id, container ] as [ string, ContainerInfo ] )
	);
	reconcileHealthyContainers();
	ensureHealthProbesForRunningContainers();
}

export function getRunningContainerForHash( hash: CommitHash, env?: RunEnv ): ContainerInfo | null {
	const image = getImageName( hash );
	return Array.from( state.containers.values() ).find(
		ci =>
			ci.Image === image &&
			ci.State === 'running' &&
			( ! env || env === extractEnvironmentFromImage( ci ) )
	);
}

export function isContainerRunning( hash: CommitHash, env?: RunEnv ): boolean {
	return !! getRunningContainerForHash( hash, env );
}

export function markContainerHealthy( containerId: string ): void {
	state.healthyContainers.add( containerId );
}

export function forgetContainerHealth( containerId: string ): void {
	state.healthyContainers.delete( containerId );
}

export function isContainerHealthy( hash: CommitHash, env?: RunEnv ): boolean {
	const container = getRunningContainerForHash( hash, env );
	if ( ! container ) {
		return false;
	}
	return state.healthyContainers.has( container.Id );
}

// Policy layer on top of isContainerHealthy: honors the healthGateEnabled kill
// switch. When the gate is disabled, any running container is considered ready
// to serve (pre-QAO-358 behavior).
export function isContainerReadyToServe( hash: CommitHash, env?: RunEnv ): boolean {
	if ( ! config.build.healthGateEnabled ) {
		return isContainerRunning( hash, env );
	}
	return isContainerHealthy( hash, env );
}

export function reconcileHealthyContainers(): void {
	const aliveIds = new Set< string >();
	for ( const container of state.containers.values() ) {
		aliveIds.add( container.Id );
	}
	for ( const id of Array.from( state.healthyContainers ) ) {
		if ( ! aliveIds.has( id ) ) {
			state.healthyContainers.delete( id );
		}
	}
	for ( const id of Array.from( state.probingContainers ) ) {
		if ( ! aliveIds.has( id ) ) {
			state.probingContainers.delete( id );
		}
	}
}

export function ensureHealthProbesForRunningContainers(): Promise< void > {
	const promises: Promise< void >[] = [];
	for ( const container of state.containers.values() ) {
		if ( container.State !== 'running' ) {
			continue;
		}
		promises.push( ensureHealthProbeFor( container ) );
	}
	// allSettled (not all) so a future change that breaks the "probe promise
	// never rejects" invariant doesn't orphan sibling probes via fail-fast.
	return Promise.allSettled( promises ).then( (): void => undefined );
}

export function getPortForContainer( hash: CommitHash, env: RunEnv ): number | boolean {
	const container = getRunningContainerForHash( hash, env );

	if ( ! container ) {
		return false;
	}

	const ports = container.Ports;

	return ports.length > 0 ? ports[ 0 ].PublicPort : false;
}

async function getRemoteBranches(): Promise< Map< string, string > > {
	const start = Date.now();

	try {
		await ensureRepoCloned( `https://github.com/${ config.repo.project }`, CALYPSO_DIR );
		await fetchRemoteBranches( CALYPSO_DIR );
	} catch ( err ) {
		l.error( { err }, 'Could not fetch repo to update branches list' );
	}

	if ( ! ( await pathExists( CALYPSO_DIR ) ) ) {
		l.error( 'Something went very wrong while trying to refresh branches' );
		return;
	}

	timing( 'git.refresh', Date.now() - start );

	try {
		return await listRemoteBranches( CALYPSO_DIR );
	} catch ( err ) {
		l.error(
			{ err, repository: config.repo.project },
			'Error creating branchName --> commitSha map'
		);
		return;
	}
}

async function gcRepoWhenIdle() {
	// Builds clone the repo.
	if ( pendingHashes.size > 0 ) {
		return;
	}

	try {
		await gcRepo( CALYPSO_DIR );
	} catch ( err ) {
		l.error( { err }, 'git gc failed' );
	}
}

// Requests wait on refreshes: gc runs after one, not inside it.
let gcPromise: Promise< void > = Promise.resolve();

// Clones of the repo fail while gc runs.
export function waitForGc() {
	return gcPromise;
}
let refreshingPromise: Promise< any > = null;
export async function refreshRemoteBranches() {
	if ( refreshingPromise ) {
		return refreshingPromise;
	}

	refreshingPromise = ( async () => {
		// git gc docs: gc alongside another writer risks corrupting the repository.
		await gcPromise;
		const branches = await getRemoteBranches();

		if ( branches ) {
			// Set with the branch map: requests wait for the first refresh only while that map is empty.
			const trunkBase = await findTrunkBase();
			state.branchHashes = new Map(
				Array.from( branches ).map( ( [ a, b ] ) => [ b, a ] as [ CommitHash, BranchName ] )
			);

			state.remoteBranches = branches;
			state.trunkBase = trunkBase;
			gcPromise = gcRepoWhenIdle();
		}
	} )();

	function letItGo() {
		refreshingPromise = null;
	}

	refreshingPromise.then( letItGo, letItGo ); // errors never bothered me anyway

	return refreshingPromise;
}

// Fetches for requests of unknown commits and branches run at most once per this, to bound git load.
const ON_DEMAND_FETCH_INTERVAL = 10 * ONE_SECOND;
let lastOnDemandFetch = -Infinity;
let onDemandFetch: Promise< void >;

// Refresh for a request; requests waiting for the interval to end share it.
export function refreshOnDemand() {
	if ( onDemandFetch ) {
		return onDemandFetch;
	}

	const wait = lastOnDemandFetch + ON_DEMAND_FETCH_INTERVAL - Date.now();
	const intervalEnd =
		wait > 0 ? new Promise( resolve => setTimeout( resolve, wait ) ) : Promise.resolve();
	onDemandFetch = intervalEnd.then( () => {
		// Requests from here on can be for heads this fetch misses.
		onDemandFetch = null;
		lastOnDemandFetch = Date.now();
		return refreshRemoteBranches();
	} );

	return onDemandFetch;
}

// Requests wait on the first refresh after a restart only; later ones are left to the refresh loop.
let firstRefresh: Promise< void >;
function waitForFirstRefresh() {
	if ( ! firstRefresh ) {
		firstRefresh = refreshRemoteBranches();
	}

	return firstRefresh;
}

// Trunk as of `config.maxTrunkBaseAgeHours` ago; the last one found if git fails.
async function findTrunkBase() {
	try {
		return await getTrunkCommitBefore(
			CALYPSO_DIR,
			Date.now() - config.maxTrunkBaseAgeHours * ONE_HOUR
		);
	} catch ( err ) {
		l.error( { err }, 'Could not find the trunk base' );
		return state.trunkBase;
	}
}

// Whether `hash` includes trunk as of `config.maxTrunkBaseAgeHours` ago.
async function hasTrunkBase( hash: CommitHash ) {
	// Unknown until the first fetch after a restart ends.
	if ( state.branchHashes.size === 0 ) {
		await waitForFirstRefresh();
	}

	const base = state.trunkBase;
	if ( ! base ) {
		return false;
	}

	if ( includesTrunkBaseOf !== base ) {
		includesTrunkBase.clear();
		includesTrunkBaseOf = base;
	}

	if ( includesTrunkBase.has( hash ) ) {
		return includesTrunkBase.get( hash );
	}

	// Images can carry commits never fetched.
	if ( ! ( await hasCommit( CALYPSO_DIR, hash ) ) ) {
		return false;
	}

	const includes = await isAncestor( CALYPSO_DIR, base, hash );
	// The base can move while git runs.
	if ( includesTrunkBaseOf === base ) {
		includesTrunkBase.set( hash, includes );
	}

	return includes;
}

export function getBranchHashes() {
	return state.branchHashes;
}

export function getKnownBranches() {
	return state.remoteBranches;
}

export function getCommitHashForBranch( branch: BranchName ): CommitHash | undefined {
	return state.remoteBranches.get( branch );
}

async function isBranchHead( hash: CommitHash, onMissing: OnMissingCommit ) {
	// Empty until the first fetch after a restart ends.
	if ( state.branchHashes.size === 0 ) {
		await waitForFirstRefresh();
	}

	if ( state.branchHashes.has( hash ) ) {
		return true;
	}

	// Only a full SHA missing from the clone can be a head pushed since the last fetch.
	if (
		onMissing === OnMissingCommit.Refuse ||
		! FULL_SHA_PATTERN.test( hash ) ||
		( await hasCommit( CALYPSO_DIR, hash ) )
	) {
		return false;
	}

	await refreshOnDemand();
	return state.branchHashes.has( hash );
}

/**
 * Whether `hash` is the head of an `origin` branch, committed within `config.maxCommitAgeHours`,
 * including trunk as of `config.maxTrunkBaseAgeHours` ago.
 * Only these commits are built and served, to contain builds, images and containers.
 */
export async function isServableCommit(
	hash: CommitHash,
	onMissing = OnMissingCommit.Fetch
): Promise< boolean > {
	if ( ! ( await isBranchHead( hash, onMissing ) ) ) {
		return false;
	}

	if ( ! commitTimes.has( hash ) ) {
		commitTimes.set( hash, await getCommitTime( CALYPSO_DIR, hash ) );
	}

	const age = Date.now() - commitTimes.get( hash );
	if ( age < -MAX_CLOCK_SKEW || age > config.maxCommitAgeHours * ONE_HOUR ) {
		return false;
	}

	return hasTrunkBase( hash );
}

async function getImageDetails( imageId: string ): Promise< ImageDetails > {
	if ( imageDetails.has( imageId ) ) {
		return imageDetails.get( imageId );
	}

	const { Config, Created } = await docker.getImage( imageId ).inspect();
	const commitEnv = ( Config.Env || [] ).find( env => env.startsWith( `${ COMMIT_SHA_ENV }=` ) );
	const commit = commitEnv && commitEnv.slice( COMMIT_SHA_ENV.length + 1 );
	const details = {
		// git takes any ref (a branch, `HEAD`): only a full SHA names one commit.
		commit: FULL_SHA_PATTERN.test( commit ) ? commit : undefined,
		createdAt: Date.parse( Created ),
	};
	imageDetails.set( imageId, details );

	return details;
}

/**
 * Whether the image runs: built from a servable commit, or within `IMAGE_GRACE_PERIOD`
 * from a commit including the trunk base.
 */
export async function isServableImage( imageId: string ): Promise< boolean > {
	const { commit, createdAt } = await getImageDetails( imageId );
	if ( ! commit ) {
		return false;
	}

	if ( Date.now() - createdAt < IMAGE_GRACE_PERIOD ) {
		return hasTrunkBase( commit );
	}

	// Built over `IMAGE_GRACE_PERIOD` ago: a head since then is already fetched.
	return isServableCommit( commit, OnMissingCommit.Refuse );
}

export function touchCommit( hash: CommitHash, env?: RunEnv ) {
	const container = getRunningContainerForHash( hash, env );
	if ( ! container ) throw `Running container for commit ${ hash } not found}`;

	const name = getContainerName( container );
	touchContainer( name );
}

export function touchContainer( name: ContainerName ) {
	state.accesses.set( name, Date.now() );
}

export function getContainerAccessTime( name: ContainerName ): number | undefined {
	return state.accesses.get( name );
}

/*
 * Get all currently running containers that have expired.
 * Expired means have not been accessed in EXPIRED_DURATION
 */
export function getExpiredContainers() {
	// Filter off containers that are still valid
	return Array.from( state.containers.values() ).filter( ( container: ContainerInfo ) => {
		if ( container.State === 'dead' || container.State === 'created' ) {
			// ignore dead and just created containers
			return false;
		}

		if ( container.State === 'exited' ) {
			// these are done, remove 'em
			return true;
		}

		const createdAgo = Date.now() - container.Created * 1000;
		const lastAccessed = getContainerAccessTime( getContainerName( container ) );

		return (
			createdAgo > CONTAINER_EXPIRY_TIME &&
			( lastAccessed === undefined || Date.now() - lastAccessed > CONTAINER_EXPIRY_TIME )
		);
	} );
}

// stop any container that hasn't been accessed within ten minutes
export async function cleanupExpiredContainers() {
	await refreshContainers();
	const expiredContainers = getExpiredContainers();
	for ( let container of expiredContainers ) {
		const containerName = getContainerName( container )

		const log = l.child({
			containerId: container.Id,
			containerName
		})

		log.info( 'Cleaning up stale container' );

		if ( container.State === 'running' ) {
			try {
				await docker.getContainer( container.Id ).stop();
				log.info( `Successfully stopped container` );
			} catch ( err ) {
				log.error( err, 'Failed to stop container' );
			}
		}
		try {
			await docker.getContainer( container.Id ).remove();
			log.info(`Successfully removed container` );
		} catch ( err ) {
			log.error( err, 'Failed to remove container' );
		}
	}
	refreshContainers();
}

const proxy = httpProxy.createProxyServer( {} ); // See (†)
export async function proxyRequestToHash( req: any, res: any ) {
	const { commitHash, runEnv } = req.session;
	let port = await getPortForContainer( commitHash, runEnv );

	if ( ! port ) {
		l.info( { port, commitHash, runEnv }, `Could not find port for commitHash` );
		res.send( 'Error setting up port!' );
		res.end();
		return;
	}

	touchCommit( commitHash, runEnv );
	proxy.web( req, res, { target: `http://localhost:${ port }` }, err => {
		if ( err && ( err as any ).code === 'ECONNRESET' ) {
			return;
		}
		l.info( { err, req, res, commitHash }, 'unexpected error occured while proxying' );
	} );
}

export function getContainerName( container: ContainerInfo ) {
	// The first character is a `/`, skip it
	return container.Names[ 0 ].substring( 1 );
}

export function findContainer( {
	id,
	image,
	env,
	status,
	name,
	sanitizedName,
}: ContainerSearchOptions ) {
	return Array.from( state.containers.values() ).find( container => {
		if ( image && ( container.Image !== image && container.ImageID !== image ) ) return false;
		if ( env && container.Labels[ 'calypsoEnvironment' ] !== env ) return false;
		if ( status && container.Status !== status ) return false;
		if ( id && container.Id !== id ) return false;
		// In the Docker internal list, names start with `/`
		if ( name && ! container.Names.includes( '/' + name ) ) return false;

		// Sanitized name is the URL friendly version of the container's name (`_` got replaced with `-`)
		if (
			sanitizedName &&
			! container.Names.map( name => name.replace( /_/g, '-' ).substr( 1 ) ).includes(
				sanitizedName
			)
		) {
			return false;
		}

		return true;
	} );
}

export async function proxyRequestToContainer( req: any, res: any, container: ContainerInfo ) {
	// In the Docker internal list, names start with `/`
	const containerName = getContainerName( container );

	if ( ! container.Ports[ 0 ] ) {
		l.info( { containerName }, `Could not find port for container` );
		throw new Error( `Could not find port for container ${ containerName }` );
	}
	const port = container.Ports[ 0 ].PublicPort;

	let retryCounter = config.proxyRetry;
	const proxyToContainer = () =>
		proxy.web( req, res, { target: `http://localhost:${ port }` }, errorHandler );

	const errorHandler = ( err: any ) => {
		if ( err && err.code === 'ECONNRESET' ) {
			retryCounter--;
			if ( retryCounter > 0 ) {
				l.warn( { err, containerName }, `ECONNRESET error occured while proxying, retrying (${retryCounter} retries left)` );
				setTimeout( proxyToContainer, 1000 );
				return
			} else {
				l.error( { err, containerName }, 'ECONNRESET error occured while proxying, no more retries left' );
			}
		}

		throw new Error( 'unexpected error occured while proxying' );
	};
	touchContainer( containerName );
	proxyToContainer();
}

/**
 * Pulls an image. Calls onProgress() when there is an update, resolves the returned promise
 * when the image is pulled
 */
export async function pullImage( imageName: ImageName, onProgress: ( data: any ) => void ):Promise<void> {
	// Store the stream in memory, so other requets can "join" and listen for the progress
	if ( ! state.pullingImages.has( imageName ) ) {
		const stream = docker.pull( imageName, {} ) as Promise< DockerodeStream >;
		state.pullingImages.set( imageName, stream );
	}

	const stream = state.pullingImages.get( imageName );
	return new Promise( async ( resolve, reject ) => {
		try {
			docker.modem.followProgress(
				await stream,
				( err: any ) => {
					state.pullingImages.delete( imageName );
					if ( err ) reject( err );
					else resolve();
				},
				onProgress
			);
		} catch( err ) {
			reject(err);
		}
	} );
}

/**
 * Asks a container nicely to stop, waits for 10 seconds and then obliterates it
 */
export async function deleteContainer( containerInfo: ContainerInfo ) {
	const container = docker.getContainer( containerInfo.Id );
	if ( containerInfo.State === 'running' ) {
		await container.stop( { t: 10 } );
	}
	await container.remove( { force: true } );
	await refreshContainers();
}

/**
 * Creates a container
 *
 * createContainer is async, but we don't keep a list of container being creates to ensure atomicity for a few reasons:
 *
 * - Creating container is quite fast (a few ms), so the chances of collisions are quite low
 * - Even if we get two requests with the same image+env at the same time, creating two separate containers for the same
 *   image is ok. Each one will get a different URL, and if one of them is not used it will get eventually cleaned up.
 */
export async function createContainer( imageName: ImageName, env: RunEnv ) {
	const exposedPort = `${ config.build.exposedPort }/tcp`;

	let freePort: number;
	try {
		freePort = await getPort();
	} catch ( err ) {
		throw new ImageError(imageName, `Error while attempting to find a free port: ${err.message}`);
	}

	try {
		const container = await docker.createContainer( {
			...config.build.containerCreateOptions,
			...envContainerConfig( env ),
			Image: imageName,
			ExposedPorts: { [ exposedPort ]: {} },
			HostConfig: {
				PortBindings: { [ exposedPort ]: [ { HostPort: freePort.toString() } ] },
			},
			Labels: {
				calypsoEnvironment: env,
			},
		} );

		if (env === 'dashboard-a4a') {
			// Append a `-a4a` suffix to the container name
			const info = await container.inspect();
			await container.rename({ name: `${info.Name.substring(1)}-a4a` });
		}

		l.info( { imageName }, `Successfully created container for ${ imageName }` );
		await refreshContainers();

		// Returns a ContainerInfo for the created container, in order to avoid exposing a real Container object.
		return findContainer( {
			id: container.id,
		} );
	} catch ( error ) {
		throw new ImageError(imageName, `Failed creating container: ${error.message}`);
	}
}

/**
 * Starts a container that was dormant (either never started, or stopped)
 */
export async function reviveContainer( containerInfo: ContainerInfo ) {
	const containerName = getContainerName( containerInfo );
	const container = docker.getContainer( containerInfo.Id );

	// Try to start the container. Due concurrent requests the container
	// maybe alredy be starting at this point anyway.
	try {
		await container.start();
		l.info( { containerName }, `Successfully started container` );
	} catch(error) {
		if (error.statusCode === 304) {
			l.info( { containerName }, `Container already started` );
		} else {
			throw new ContainerError(containerName, `Failed reviving ${containerInfo.State} container: ${error.message}`);
		}
	}

	// Refresh intenerl info about container and return the updated info for this container
	await refreshContainers();
	return findContainer( { id: container.id } );
}
