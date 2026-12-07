mod commands;
mod diagnostics;
mod drafts;
mod models;

#[path = "storage/mod.rs"]
mod storage_impl;

#[tauri::command]
async fn confirm_window_close(window: tauri::WebviewWindow) -> Result<(), String> {
    use tauri::Manager;
    let app = window.app_handle().clone();
    let label = window.label().to_owned();
    tauri::async_runtime::spawn_blocking(move || commands::codex::shutdown(&app, &label))
        .await
        .map_err(|_| "无法清理 Codex 子进程")?;
    window
        .destroy()
        .map_err(|error| format!("关闭窗口失败：{error}"))
}

pub fn run() {
    diagnostics::begin();
    // Explicit offline acceptance switch; does not open or change a project.
    if std::env::args().any(|arg| arg == "--diagnostic-startup-failure-test") {
        diagnostics::fail("synthetic failure", true);
        return;
    }
    let builder = tauri::Builder::default()
        .manage(commands::codex::CodexState::default())
        .setup(|app| {
            diagnostics::stage("STARTUP_SETUP_ENTER");
            let window = tauri::WebviewWindowBuilder::from_config(
                app,
                app.config()
                    .app
                    .windows
                    .first()
                    .ok_or("WINDOW_CONFIG_MISSING")?,
            )?;
            #[cfg(windows)]
            let window = if let Some(probe) = diagnostics::webview_probe(std::env::args_os())? {
                window
                    .additional_browser_args(&probe.browser_arguments)
                    .data_directory(probe.data_directory)
            } else {
                window
            };
            diagnostics::stage("STARTUP_CONFIG_READY");
            diagnostics::stage("STARTUP_WEBVIEW_BUILD_BEGIN");
            window
                .on_navigation(commands::navigation::workspace_navigation_allowed)
                .on_page_load(|_, payload| {
                    diagnostics::stage(match payload.event() {
                        tauri::webview::PageLoadEvent::Started => "STARTUP_PAGE_LOAD_STARTED",
                        tauri::webview::PageLoadEvent::Finished => "STARTUP_PAGE_LOAD_FINISHED",
                    });
                })
                .build()?;
            diagnostics::stage("STARTUP_WEBVIEW_BUILD_DONE");
            Ok(())
        })
        .on_window_event(|window, event| {
            if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                use tauri::Emitter;
                api.prevent_close();
                let _ = window.emit("novelforge:request-close", ());
            }
            if matches!(event, tauri::WindowEvent::Destroyed) {
                commands::codex::close(window);
            }
        })
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![
            confirm_window_close,
            drafts::put_draft_snapshot,
            drafts::list_draft_snapshots,
            drafts::acknowledge_draft_snapshot,
            commands::updates::check_updates,
            commands::guard::save_document_checked,
            commands::guard::save_document_annotated,
            commands::guard::rename_node_checked,
            commands::guard::release_project,
            commands::guard::release_project_lease,
            commands::guard::retain_project_lease,
            commands::project::prepare_open_project,
            commands::backup::backup_project,
            commands::auto_backup::auto_backup_status,
            commands::auto_backup::configure_auto_backup,
            commands::auto_backup::run_auto_backup,
            commands::auto_backup::cleanup_auto_backups,
            commands::backup::validate_backup,
            commands::backup::restore_backup,
            commands::navigation::open_external_url,
            commands::project::create_project,
            commands::project::create_import_project,
            commands::project::open_project,
            commands::rescue::inspect_project_rescue,
            commands::rescue::verify_project_recovery,
            commands::history_cleanup::preview_history_cleanup,
            commands::history_cleanup::apply_history_cleanup,
            commands::project::list_documents,
            commands::manuscript::create_node,
            commands::manuscript::set_node_status,
            commands::manuscript::reorder_node,
            commands::manuscript::move_node,
            commands::manuscript::copy_node,
            commands::manuscript::delete_node,
            commands::manuscript::get_document,
            commands::recovery::list_recovery,
            commands::recovery::read_recovery,
            commands::recovery::recovery_as_chapter,
            commands::recovery::restore_recovery,
            commands::recovery::discard_recovery,
            commands::recovery::list_history,
            commands::recovery::list_history_page,
            commands::recovery::create_history_snapshot,
            commands::recovery::read_history,
            commands::recovery::restore_history,
            commands::entities::upsert_entity,
            commands::entities::upsert_entity_checked,
            commands::entity_history::list_entity_history,
            commands::entity_history::name_entity_version,
            commands::entity_history::restore_entity_version,
            commands::chapter_memory::confirm_chapter_memory,
            commands::manuscript_import::import_manuscript,
            commands::revision_workbench::list_revision_rounds,
            commands::revision_workbench::create_revision_round,
            commands::revision_workbench::open_revision_round,
            commands::revision_workbench::save_revision_candidate,
            commands::revision_workbench::rebase_revision_chapter,
            commands::revision_workbench::confirm_revision_chapter,
            commands::wiki_rename::apply_wiki_rename,
            commands::wiki_rename::undo_wiki_rename,
            commands::wiki_rename::list_wiki_renames,
            commands::entities::import_attachment,
            commands::entities::open_attachment,
            commands::entities::delete_entity,
            commands::entities::list_entities,
            commands::trash::list_trash,
            commands::trash::empty_trash,
            commands::trash::restore_trash,
            commands::trash::permanent_delete,
            commands::search::search_project,
            commands::search::search_project_page,
            commands::consistency::check_consistency,
            commands::ai::ai_complete,
            commands::ai::ai_complete_stream,
            commands::ai::provider::ai_models,
            commands::ai::ai_cancel,
            commands::codex::codex_status,
            commands::codex::codex_models,
            commands::codex::codex_login,
            commands::codex::codex_generate,
            commands::codex::codex_cancel,
            commands::codex::codex_check_cancel,
            commands::statistics::get_statistics,
            commands::export::export_project,
            commands::export::export_preflight,
            commands::export::open_export_output,
            commands::project::read_logs,
            commands::project::update_project
        ]);
    diagnostics::stage("STARTUP_RUN_ENTER");
    if let Err(error) = builder.run(tauri::generate_context!()) {
        diagnostics::fail(&error.to_string(), false);
    }
}

#[cfg(test)]
mod rust_tests;

#[cfg(test)]
mod reliability_contract_tests;
