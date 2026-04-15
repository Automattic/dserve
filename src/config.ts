import Dockerode from 'dockerode';
import { DockerRepository, RunEnv } from './api';

type Readonly< T > = { readonly [ P in keyof T ]: T[ P ] };
type AppConfig = Readonly< {
	build: BuildConfig;
	repo: RepoConfig;
	envs: EnvsConfig;
	allowedDockerRepositories: AllowedDockerRepositories;
	allowedLabels: AllowedLabels;
	maxCommitAgeHours: number;
	maxTrunkBaseAgeHours: number;
	proxyRetry: number;
} >;

type BuildConfig = Readonly< {
	containerCreateOptions?: Dockerode.ContainerCreateOptions;
	exposedPort: number;
	logFilename: string;
	tagPrefix: string;
	healthPath: string;
	healthProbeIntervalMs: number;
	healthProbeCeilingMs: number;
	healthGateEnabled: boolean;
} >;

type RepoConfig = Readonly< {
	project: string;
} >;

type EnvsConfig = Readonly< RunEnv[] >;

type AllowedDockerRepositories = Readonly< DockerRepository[] >;

type AllowedLabels = Readonly< Record< string, string > >;

export const config: AppConfig = {
	build: {
		containerCreateOptions: {},
		exposedPort: 3000,
		logFilename: 'dserve-build-log.txt',
		tagPrefix: 'dserve-wpcalypso',
		healthPath: '/health',
		healthProbeIntervalMs: 500,
		healthProbeCeilingMs: 30000,
		// Kill switch for the container-readiness gate. Set the env var
		// DSERVE_HEALTH_GATE_ENABLED=false to fall back to pre-QAO-358 behavior
		// (proxy to any running container). Requires a dserve restart to take effect.
		healthGateEnabled: process.env.DSERVE_HEALTH_GATE_ENABLED !== 'false',
	},

	repo: {
		project: 'Automattic/wp-calypso',
	},

	envs: [ 'calypso', 'jetpack', 'a8c-for-agencies', 'dashboard', 'dashboard-a4a' ],

	allowedDockerRepositories: [ 'registry.a8c.com' ],

	allowedLabels: {
		'com.a8c.target': 'calypso-live',
	},

	// Only branch heads committed within this many hours are built and served.
	maxCommitAgeHours: 24,

	// Only branches including trunk as of this many hours ago are built and served.
	maxTrunkBaseAgeHours: 24,

	// When the proxy to the container fails with a ECONNRESET error, retry this number
	// of times.
	proxyRetry: 3,
};

export function envContainerConfig( environment: RunEnv ): Dockerode.ContainerCreateOptions {
	switch ( environment ) {
		case 'calypso':
		default:
			return {
				Env: [ 'NODE_ENV=horizon', 'CALYPSO_ENV=horizon' ],
			};
		case 'jetpack':
			return {
				Env: [ 'NODE_ENV=jetpack-cloud-horizon', 'CALYPSO_ENV=jetpack-cloud-horizon' ],
			};
		case 'a8c-for-agencies':
			return {
				Env: [ 'NODE_ENV=a8c-for-agencies-horizon', 'CALYPSO_ENV=a8c-for-agencies-horizon' ],
			};
    case 'dashboard':
    case 'dashboard-a4a':
			return {
				Env: [ 'NODE_ENV=dashboard-horizon', 'CALYPSO_ENV=dashboard-horizon' ],
			};
	}
}
