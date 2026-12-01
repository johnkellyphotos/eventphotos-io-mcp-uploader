/** Tools of the remote EventPhotos IO MCP server (docs/mcp-spec.md 5.1 and 5.4) that the companion calls. */
export enum RemoteTool {
    LIST_EVENTS = 'list_events',
    GET_UPLOAD_TARGET = 'get_upload_target',
    GET_FTP_SUBLOGIN = 'get_ftp_sublogin',
    ROTATE_FTP_SUBLOGIN = 'rotate_ftp_sublogin',
    GET_INTAKE_STATUS = 'get_intake_status',
    GET_EVENT_LINKS = 'get_event_links',
    LIST_IMAGE_FOLDERS = 'list_image_folders',
    ADD_IMAGE_FOLDER = 'add_image_folder',
    ADD_MONITORED_FOLDER = 'add_monitored_folder',
    GET_UPLOAD_SETTINGS = 'get_upload_settings',
    UPDATE_UPLOAD_SETTINGS = 'update_upload_settings',
    ESTIMATE_UPLOAD_COST = 'estimate_upload_cost',
    GET_PHOTO_SALES_SETTINGS = 'get_photo_sales_settings',
    UPDATE_PHOTO_SALES_SETTINGS = 'update_photo_sales_settings',
    GET_RESULTS_IMPORT_STATUS = 'get_results_import_status',
    PREVIEW_RESULTS_URL = 'preview_results_url',
    IMPORT_RESULTS = 'import_results',
}

export enum RemoteArgument {
    EVENT_ID = 'event_id',
    STATUS = 'status',
    LIMIT = 'limit',
    OFFSET = 'offset',
    FOLDER_ID = 'folder_id',
    NAME = 'name',
    PHOTO_COUNT = 'photo_count',
    URL = 'url',
    RESULT_SET_IDS = 'result_set_ids',
    MODE = 'mode',
    CONFIRMED = 'confirmed',
}
