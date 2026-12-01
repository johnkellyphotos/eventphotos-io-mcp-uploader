import { AcceptedExtension } from './ImageType.js';

const DEFAULT_TYPES: readonly string[] = Object.values(AcceptedExtension);
const LEADING_DOTS = /^\.+/;
const EXTENSION = /^[a-z0-9]{1,10}$/;

/**
 * The file extensions the FTP intake imports: get_upload_target's imported_file_types when the server sends them
 * (so new types such as .jpe follow the server), otherwise the built-in JPEG and TIFF list.
 */
export class IntakeFileTypes {
    private types: readonly string[] = DEFAULT_TYPES;
    private answered = false;

    /** Whether EventPhotos IO has answered get_upload_target in this session (with or without a list). */
    get fromServer(): boolean {
        return this.answered;
    }

    update(serverTypes: readonly string[] | undefined): void {
        this.answered = true;
        const usable = (serverTypes ?? [])
            .map((type) => type.trim().toLowerCase().replace(LEADING_DOTS, ''))
            .filter((type) => EXTENSION.test(type));
        this.types = usable.length > 0 ? [...new Set(usable)] : DEFAULT_TYPES;
    }

    list(): string[] {
        return [...this.types];
    }

    accepts(extension: string): boolean {
        return this.types.includes(extension);
    }
}
