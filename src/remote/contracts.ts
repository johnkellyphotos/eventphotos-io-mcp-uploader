import { z } from 'zod';

export enum FtpTlsMode {
    EXPLICIT = 'explicit',
}

/** get_upload_target: the event's FTP readiness, monitored FTP folders and photo categories. */
export const UploadTargetSchema = z.looseObject({
    event: z.record(z.string(), z.unknown()).optional(),
    ftp: z.looseObject({
        ready: z.boolean(),
        state: z.string().optional(),
        summary: z.string().optional(),
    }),
    monitored_folders: z.array(z.looseObject({
        category_id: z.number().int().nullable(),
        expires_at: z.string().nullable().optional(),
        untrusted: z.looseObject({
            folder_path: z.string().min(1),
            category: z.string().nullable(),
        }),
    })),
    categories: z.array(z.looseObject({
        category_id: z.number().int(),
        untrusted: z.looseObject({ name: z.string() }),
    })).optional(),
    ftp_manager_url: z.string().optional(),
    imported_file_types: z.array(z.string()).optional(),
    limits: z.looseObject({
        min_file_kb: z.number().int().nonnegative(),
        max_file_mb: z.number().int().positive(),
    }).optional(),
    upload_settings: z.looseObject({
        accept_uploads: z.boolean(),
        max_photos: z.number().int().nonnegative(),
    }).optional(),
});

export type UploadTarget = z.infer<typeof UploadTargetSchema>;
export type MonitoredFolder = UploadTarget['monitored_folders'][number];

/**
 * get_ftp_sublogin and rotate_ftp_sublogin (docs/mcp-spec.md 5.4). tls is checked separately so that anything other
 * than explicit TLS is refused with a clear message.
 */
export const FtpSubloginSchema = z.looseObject({
    host: z.string().min(1),
    port: z.number().int().min(1).max(65535),
    tls: z.string(),
    username: z.string().min(1),
    password: z.string().min(1).nullable(),
    events_root: z.string().min(1),
    sublogin_id: z.number().int(),
    created: z.boolean(),
});

export type FtpSublogin = z.infer<typeof FtpSubloginSchema>;

/** get_intake_status: only the blocks are read here; the AI reads the rest through the pass-through tool. */
export const IntakeStatusSchema = z.looseObject({
    blocked: z.array(z.looseObject({
        turning_photos_away: z.boolean(),
        label: z.string().optional(),
        message: z.string(),
    })).default([]),
    intake_page: z.string().optional(),
});

export type IntakeStatus = z.infer<typeof IntakeStatusSchema>;

/** list_image_folders: the event's image folders (photo categories), each with its monitored FTP folders. */
export const ImageFoldersSchema = z.looseObject({
    event_id: z.number().int(),
    folders: z.array(z.looseObject({
        folder_id: z.number().int(),
        sort_order: z.number().int().optional(),
        photo_count: z.number().int().nonnegative().default(0),
        monitored: z.array(z.looseObject({
            monitor_id: z.number().int(),
            expires_at: z.string().nullable().optional(),
            untrusted: z.looseObject({ folder_path: z.string().min(1) }),
        })).default([]),
        untrusted: z.looseObject({ name: z.string() }),
    })),
});

export type ImageFolders = z.infer<typeof ImageFoldersSchema>;
export type ImageFolder = ImageFolders['folders'][number];
export type FolderMonitor = ImageFolder['monitored'][number];

/** add_image_folder. */
export const AddedImageFolderSchema = z.looseObject({
    folder_id: z.number().int(),
    untrusted: z.looseObject({ name: z.string() }),
});

/** add_monitored_folder. */
export const AddedMonitorSchema = z.looseObject({
    monitor_id: z.number().int(),
    folder_id: z.number().int(),
    expires_at: z.string().nullable().optional(),
    created: z.boolean().optional(),
    untrusted: z.looseObject({ folder_path: z.string().min(1) }),
});

/** estimate_upload_cost: credits for a number of photos at the event's current upload settings. */
export const UploadCostSchema = z.looseObject({
    photo_count: z.number().int().nonnegative(),
    credits_per_photo: z.number().nonnegative(),
    total_credits: z.number().nonnegative(),
    balance: z.number(),
    shortfall: z.number().nonnegative(),
    accept_uploads: z.boolean(),
    max_photos: z.number().int().nonnegative(),
    photos_over_max: z.number().int().nonnegative(),
    warnings: z.array(z.string()).default([]),
    edit_preset: z.string().nullable().default(null),
    keep_original: z.boolean().default(false),
});

export type UploadCost = z.infer<typeof UploadCostSchema>;

/** get_upload_settings: the edit preset applied to new photos (one of edit_preset_options) and whether originals are kept. */
export const UploadEditSettingsSchema = z.looseObject({
    edit_preset_id: z.number().int().nullable().default(null),
    edit_preset_options: z.array(z.looseObject({
        preset_id: z.number().int(),
        untrusted: z.looseObject({ name: z.string().nullable() }),
    })).default([]),
    keep_original: z.boolean().default(false),
});
