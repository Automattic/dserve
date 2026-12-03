import { config } from './config';

export class ContainerError extends Error {
    containerName: string;
    constructor(containerName:string, message:string) {
        super(message);
        this.containerName = containerName;
        Error.captureStackTrace(this, ContainerError);
    }
}

export class ImageError extends Error {
    imageName: string;
    constructor(imageName:string, message:string) {
        super(message);
        this.imageName = imageName;
        Error.captureStackTrace(this, ImageError);
    }
}

export class ImageNotFound extends ImageError {
    constructor(name:string) {
        super(name, "Docker image not found");
    }
}

export class InvalidImage extends ImageError {
    constructor(name:string) {
        super(name, "Image is invalid");
    }
}

const maxAgeText = () =>
    `committed in the last ${ config.maxCommitAgeHours } hours and including trunk as of ${ config.maxTrunkBaseAgeHours } hours ago`;

export class ImageNotBranchHead extends ImageError {
    constructor(name:string) {
        super(name, `Only images built from the latest commit of a branch, ${ maxAgeText() }, can be loaded.`);
    }
}

export class NotBranchHead extends Error {
    commitHash: string;
    constructor(commitHash:string) {
        super(`Only the latest commit of a branch, ${ maxAgeText() }, can be loaded. Use the full commit SHA of a branch head, or ?branch=<name>.`);
        this.commitHash = commitHash;
        Error.captureStackTrace(this, NotBranchHead);
    }
}

export class InvalidRegistry extends Error {
    registry: string;
    constructor(registry:string) {
        super("Docker registry is invalid");
        this.registry = registry;
        Error.captureStackTrace(this, InvalidRegistry);
    }
}


