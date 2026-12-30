mod commands;
mod export;
mod index;
mod knowledge;
pub mod library_marker;
mod tray;

// Re-exports for integration tests under `tests/`. Kept narrow — only the
// primitives tests need to drive the real sandbox plumbing from outside the
// crate (see `tests/sandbox_isolation.rs`, `tests/watcher_integration.rs`).
pub use commands::network_proxy;
pub use commands::sandbox;
pub use commands::sandbox_monitor;
pub use commands::watcher;
// Exposed for the `calibrate_model_fit` example, which links the engine
// directly so the fit/speed math stays single-source (no JS reimplementation).
pub use commands::model_fit;

use commands::*;
use index::IndexState;
use tauri::{Emitter, Manager, RunEvent};
use tauri_plugin_log::{Target, TargetKind, RotationStrategy, TimezoneStrategy};

#[tauri::command]
fn open_devtools(webview_window: tauri::WebviewWindow) {
    webview_window.open_devtools();
}

#[tauri::command]
fn set_log_level(level: String) {
    let filter = match level.as_str() {
        "error" => log::LevelFilter::Error,
        "warn" => log::LevelFilter::Warn,
        "info" => log::LevelFilter::Info,
        "debug" => log::LevelFilter::Debug,
        _ => log::LevelFilter::Warn,
    };
    log::set_max_level(filter);
    log::info!(target: "notesage::settings", "Log level set to {}", level);
}

/// Build the process-wide multi-threaded Tokio runtime that `run()` enters
/// before the Tauri builder starts. Entering this runtime on the main thread is
/// what gives plugin `setup` hooks a reactor for `tokio::spawn`; without it a
/// plugin that spawns from `setup` panics at startup with "there is no reactor
/// running" — see `run()` and the regression test below.
fn build_app_runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Runtime::new().expect("failed to build Tokio runtime")
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Establish and ENTER a Tokio runtime for the whole process BEFORE the
    // Tauri builder runs. A plugin that calls the global `tokio::spawn` from its
    // `setup` hook panics with "there is no reactor running, must be called from
    // the context of a Tokio 1.x runtime" unless a runtime is entered on the main
    // thread at plugin-setup time. Tauri's default runtime is not entered there,
    // so we create one, hand it to Tauri (`async_runtime::set`) so everything
    // shares a single runtime, and keep the enter-guard alive for the app's
    // lifetime. `runtime` + `_runtime_guard` are held as locals through the
    // blocking `builder.run(...)` call below.
    //
    // Found the hard way in v0.46.0-alpha.17/18, when a since-removed analytics
    // plugin spawned from `setup` and crashed every release build at startup.
    // reqwest 0.13's rustls backend requires a process-default CryptoProvider
    // and panics "No provider set" when building any client without one. On
    // desktop the panic lands in a worker thread and hides; on iOS, Tauri's
    // dev-server proxy builds a client during startup and the panic kills the
    // app before the first frame. Install ring exactly once, up front.
    let _ = rustls::crypto::ring::default_provider().install_default();

    let runtime = build_app_runtime();
    tauri::async_runtime::set(runtime.handle().clone());
    let _runtime_guard = runtime.enter();

    #[allow(unused_mut)]
    let mut builder = tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_deep_link::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        .plugin(tauri_plugin_http::init());

    // Notifications: Tauri's plugin on desktop only. Its iOS delegate
    // force-unwraps a map of the notifications it scheduled itself, so any
    // notification ours posts (badge refresh, Share Extension, a tap after a
    // relaunch) would crash the app in it. iOS owns the layer in the native
    // plugin (`Notifier.swift`); the Cargo dependency stays so the
    // capability file keeps validating.
    #[cfg(not(target_os = "ios"))]
    {
        builder = builder.plugin(tauri_plugin_notification::init());
    }

    // iOS native bridge (security-scoped library access). A plugin crate with
    // its own Swift Package — see crates/tauri-plugin-notesage-ios — because
    // that is the only shape where Tauri resolves the Swift `@_cdecl` entry
    // point at link time.
    #[cfg(target_os = "ios")]
    {
        builder = builder.plugin(tauri_plugin_notesage_ios::init());
    }

    // Desktop-only plugins. `tauri_plugin_window_state` restores window
    // geometry and `tauri_plugin_autostart` installs a LaunchAgent — neither
    // concept exists on iOS, where both crates' APIs are compiled out.
    #[cfg(desktop)]
    {
        builder = builder
            .plugin(tauri_plugin_window_state::Builder::new().build())
            .plugin(tauri_plugin_autostart::init(
                tauri_plugin_autostart::MacosLauncher::LaunchAgent,
                None,
            ));
    }

    // WebDriver plugin for real E2E testing (only when compiled with `--features e2e-testing`)
    #[cfg(feature = "e2e-testing")]
    {
        builder = builder.plugin(tauri_plugin_webdriver::init());
    }

    let builder = builder
        .plugin(
            tauri_plugin_log::Builder::new()
                .targets([
                    Target::new(TargetKind::Stdout),
                    Target::new(TargetKind::LogDir {
                        file_name: Some("notesage".into()),
                    }),
                ])
                .rotation_strategy(RotationStrategy::KeepOne)
                .max_file_size(5_000_000) // 5MB per file
                .timezone_strategy(TimezoneStrategy::UseLocal)
                .level(log::LevelFilter::Debug)
                .build(),
        )
        .manage(WatcherState::new())
        .manage(AcpState::new())
        .manage(CopilotLspState::new())
        .manage(McpState::new())
        .manage(TranscriptionState::new())
        .manage(RecordingState::new())
        .manage(UnsavedDocumentState::new())
        .manage(LocalInferenceState::new())
        .manage(AiStreamState::new())
        .manage(AgentManagerState::new())
        .manage(NetworkProxyState::new())
        .manage(SandboxMonitorState::new())
        .manage(IndexState::new())
        .manage(knowledge::KnowledgeState::new())
        .manage(tray::TrayState::new())
        .manage(html_preview::HtmlPreviewState::new())
        .manage(AutomationSchedulerState::new())
        // Serves the HTML viewer's sandboxed-iframe documents from a real origin
        // with their own (empty) CSP, instead of a `blob:` URL that inherits the
        // app's hardened CSP and gets blanked by `frame-ancestors 'none'`. See
        // commands/html_preview.rs for the full rationale.
        .register_uri_scheme_protocol("htmlpreview", |ctx, request| {
            html_preview::handle_request(ctx, request)
        })
        ;

    // iOS registers ONLY the mobile shell's command surface. The desktop list
    // below contains broad write/exec/credential commands (`write_file` on
    // arbitrary absolute paths, `delete_path`, `get_credential`,
    // `acp_agent_spawn`, `run_in_terminal`, …) that the mobile shell never
    // calls — but "the frontend doesn't call it" is not a security boundary.
    // Gating them out of the iOS binary keeps the documented posture real at
    // the IPC layer. Since #586 the posture is "reads + three allowlisted
    // note-editing writes", not read-only: `ios_write_file` /
    // `ios_create_file` / `ios_create_directory` are library-root-confined
    // (sanitized relative paths, no delete/rename/exec) — an XSS-class bug in
    // the mobile WebView can at worst scribble text inside the granted
    // Notesage folder, never touch credentials, arbitrary paths, or spawn
    // anything.
    #[cfg(target_os = "ios")]
    let builder = builder.invoke_handler(tauri::generate_handler![
        ios_pick_library_folder,
        ios_get_library_grant,
        ios_setup_library,
        ios_set_library_mode,
        ios_clear_library_grant,
        ios_list_directory,
        ios_read_file,
        ios_read_binary,
        ios_write_file,
        ios_create_file,
        ios_create_directory,
        ios_rename_file,
        ios_delete_file,
        ios_move_file,
        ios_quick_look,
        ios_thumbnail,
        ios_inline_article_images,
        ios_find_upgradable_articles,
        ios_article_thumbnail,
        ios_text_prompt,
        ios_content_ready,
        ios_context_menu,
        ios_entry_menu,
        ios_ensure_directory,
        ios_set_chrome,
        ios_set_library_browsing,
        ios_set_library_speech,
        ios_set_library_view,
        ios_set_library_filter,
        ios_reload_library_screens,
            ios_present_report,
            ios_nav_shell_present,
            ios_nav_shell_prepare,
            ios_nav_shell_push,
            ios_nav_shell_pop,
            ios_nav_shell_pop_to_root,
            ios_nav_shell_set_title,
            ios_nav_shell_rendered,
            ios_nav_shell_set_action,
            ios_nav_shell_dismiss,
            ios_dismiss_report,
            ios_find_in_report,
            ios_post_to_report,
            ios_share_file,
            ios_ensure_downloaded,
            ios_stat_file,
            ios_speech_start,
            ios_speech_pause,
            ios_speech_resume,
            ios_speech_stop,
            ios_speech_skip,
            ios_speech_set_rate,
            ios_speech_state,
            ios_speech_voices,
            ios_speech_set_voice,
            ios_recording_start,
            ios_recording_pause,
            ios_recording_resume,
            ios_recording_stop,
            ios_recording_state,
            ios_recording_recover,
            ios_audio_play,
            ios_audio_pause,
            ios_audio_resume,
            ios_audio_stop,
            ios_audio_seek,
            ios_audio_skip,
            ios_audio_set_rate,
            ios_audio_state,
            ios_notification_status,
            ios_notification_request,
            ios_notification_set_prefs,
            ios_inbox_unread_count,
            ios_thumb_cache_get,
            ios_thumb_cache_put,
            ios_consume_launch_route,
            ios_open_settings,
        render_markdown_fragment,
        repair_html_doctype,
        article_source_url,
        article_card_meta,
        ios_article_card_meta,
        fetch_page_html,
        splice_article_header,
        html_preview_register,
        html_preview_unregister,
        log_frontend,
        set_log_level,
    ]);

    #[cfg(not(target_os = "ios"))]
    let builder = builder.invoke_handler(tauri::generate_handler![
            open_devtools,
            set_log_level,
            read_file,
            read_binary_file,
            write_file,
            stash_unsaved_document,
            clear_unsaved_document,
            recover_unsaved_document,
            list_directory,
            list_files_shallow,
            create_file,
            create_directory,
            copy_file,
            copy_directory,
            rename_path,
            list_automations,
            save_automation,
            delete_automation,
            resolve_automation_write_path,
            set_automations_enabled,
            reload_automation_schedule,
            delete_path,
            trash_path,
            trash_paths,
            path_exists,
            file_size,
            audio_file_status,
            allow_asset_dir,
            ios_pick_library_folder,
            ios_get_library_grant,
            ios_setup_library,
            ios_set_library_mode,
            ios_clear_library_grant,
            ios_list_directory,
            ios_read_file,
            ios_read_binary,
            ios_write_file,
            ios_create_file,
            ios_create_directory,
            ios_rename_file,
            ios_delete_file,
            ios_move_file,
            ios_quick_look,
            ios_thumbnail,
            ios_inline_article_images,
            ios_find_upgradable_articles,
            ios_article_thumbnail,
            ios_text_prompt,
            ios_content_ready,
            ios_context_menu,
            ios_entry_menu,
        ios_entry_menu,
            ios_ensure_directory,
        ios_ensure_directory,
        ios_context_menu,
        ios_entry_menu,
        ios_ensure_directory,
        ios_content_ready,
        ios_context_menu,
        ios_entry_menu,
        ios_ensure_directory,
            ios_set_chrome,
            ios_set_library_browsing,
            ios_set_library_speech,
            ios_set_library_view,
            ios_set_library_filter,
            ios_reload_library_screens,
            ios_present_report,
            ios_nav_shell_present,
            ios_nav_shell_prepare,
            ios_nav_shell_push,
            ios_nav_shell_pop,
            ios_nav_shell_pop_to_root,
            ios_nav_shell_set_title,
            ios_nav_shell_rendered,
            ios_nav_shell_set_action,
            ios_nav_shell_dismiss,
            ios_dismiss_report,
            ios_find_in_report,
            ios_post_to_report,
            ios_share_file,
            ios_ensure_downloaded,
            ios_stat_file,
            ios_speech_start,
            ios_speech_pause,
            ios_speech_resume,
            ios_speech_stop,
            ios_speech_skip,
            ios_speech_set_rate,
            ios_speech_state,
            ios_speech_voices,
            ios_speech_set_voice,
            ios_recording_start,
            ios_recording_pause,
            ios_recording_resume,
            ios_recording_stop,
            ios_recording_state,
            ios_recording_recover,
            ios_audio_play,
            ios_audio_pause,
            ios_audio_resume,
            ios_audio_stop,
            ios_audio_seek,
            ios_audio_skip,
            ios_audio_set_rate,
            ios_audio_state,
            ios_notification_status,
            ios_notification_request,
            ios_notification_set_prefs,
            ios_inbox_unread_count,
            ios_thumb_cache_get,
            ios_thumb_cache_put,
            ios_consume_launch_route,
            ios_open_settings,
            open_folder_dialog,
            open_file_dialog,
            run_in_terminal,
            ai_generate_text,
            ai_chat,
            ai_chat_stream,
            ai_chat_stream_cancel,
            ollama_fim_completion,
            openai_completions_fim,
            local_bundled_fim,
            list_models,
            get_home_dir,
            get_device_name,
            reveal_in_finder,
            git_check_available,
            git_is_repo,
            git_init,
            git_get_config,
            git_set_config,
            git_status,
            git_branch_current,
            git_branch_list,
            git_branch_switch,
            git_stage,
            git_unstage,
            git_commit,
            git_diff_files,
            git_diff_file,
            export_pdf,
            export_pptx,
            export_docx,
            render_html,
            render_markdown_preview,
            article_card_meta,
            inbox_card_meta,
            article_lead_image,
            render_markdown_fragment,
            repair_html_doctype,
            save_binary_file,
            import_pptx_template,
            list_pptx_templates,
            delete_pptx_template,
            migrate_user_content_paths,
            watch_directory,
            mark_self_write,
            clear_self_write,
            get_icloud_path,
            migrate_to_icloud,
            migrate_from_icloud,
            icloud_ensure_downloaded,
            get_library_container_path,
            read_library_marker,
            migrate_library_entry,
            list_evicted_placeholders,
            library_container_access,
            agent_resolve_binary,
            agent_install,
            agent_uninstall,
            agent_check_updates,
            agent_update,
            commands::local_agent::local_agent_write_config,
            acp_agent_check_availability,
            acp_agent_spawn,
            acp_agent_authenticate,
            acp_agent_exists,
            acp_is_agent_alive,
            acp_agent_stop,
            acp_agent_reconnect,
            acp_agent_smoke_test,
            acp_session_new,
            acp_session_load,
            acp_session_prompt,
            acp_supports_images,
            acp_session_cancel,
            acp_session_set_mode,
            acp_session_set_config_option,
            acp_session_close,
            acp_session_list,
            acp_session_resume,
            acp_session_fork,
            acp_permission_respond,
            copilot_lsp_check_availability,
            copilot_lsp_start,
            copilot_lsp_stop,
            copilot_lsp_status,
            copilot_lsp_sign_in,
            copilot_lsp_finish_auth,
            copilot_lsp_did_open,
            copilot_lsp_did_change,
            copilot_lsp_did_close,
            copilot_lsp_did_focus,
            copilot_lsp_request_completion,
            copilot_lsp_did_show_completion,
            copilot_lsp_accept_completion,
            copilot_lsp_conversation_create,
            copilot_lsp_conversation_turn,
            copilot_lsp_conversation_destroy,
            copilot_lsp_conversation_models,
            copilot_lsp_context_response,
            copilot_lsp_tool_result,
            copilot_lsp_tool_confirmation_response,
            // SQLite document index
            index::index_init,
            index::index_open,
            index::index_set_library_roots,
            index::index_file,
            index::index_reset,
            index::index_tags,
            index::index_tag_occurrences,
            index::index_mentions,
            index::index_mention_occurrences,
            index::index_search_research,
            index::index_tasks,
            index::index_toggle_task,
            index::index_goals,
            index::index_search_content,
            index::index_search_filenames,
            index::get_backlinks,
            index::get_outlinks,
            index::get_broken_links,
            index::resolve_wikilink,
            // Knowledge: digests, topics and claims (desktop only, like the index)
            knowledge::knowledge_candidates,
            knowledge::knowledge_source_text,
            knowledge::knowledge_save_digest,
            knowledge::knowledge_mark_skipped,
            knowledge::knowledge_sync,
            knowledge::knowledge_overview,
            knowledge::knowledge_topics,
            knowledge::knowledge_topic_names,
            knowledge::knowledge_topic,
            knowledge::knowledge_for_source,
            knowledge::knowledge_for_sources,
            knowledge::knowledge_search,
            knowledge::knowledge_topic_withheld,
            knowledge::knowledge_forget_source,
            knowledge::knowledge_merge_topics,
            knowledge::knowledge_unmerge_topic,
            knowledge::knowledge_rename_topic,
            knowledge::knowledge_save_topic_check,
            knowledge::knowledge_clear_topic_check,
            knowledge::knowledge_health,
            knowledge::knowledge_topic_map,
            knowledge::knowledge_folder_sources,
            knowledge::knowledge_forget_folder,
            knowledge::meaning::knowledge_meaning_status,
            knowledge::meaning::knowledge_meaning_download,
            knowledge::meaning::knowledge_meaning_cancel_download,
            knowledge::meaning::knowledge_meaning_remove,
            knowledge::meaning::knowledge_meaning_prepare,
            knowledge::meaning::knowledge_search_meaning,
            commands::ocr::ocr_available,
            commands::ocr::ocr_recognize_image,
            discover_skills,
            extract_skill_tools,
            read_skill_content,
            execute_skill_script,
            hash_skill_script,
            read_agent_instructions,
            extract_bundled_skills,
            discover_agents,
            read_agent_content,
            cleanup_bundled_agents,
            mcp_start_server,
            mcp_validate_server,
            mcp_stop_server,
            mcp_restart_server,
            mcp_list_tools,
            mcp_call_tool,
            mcp_get_server_status,
            mcp_discover_configs,
            mcp_config_problems,
            mcp_import_configs,
            mcp_save_config,
            mcp_check_import_sources,
            mcp_catalog_list,
            mcp_oauth_status,
            mcp_oauth_logout,
            mcp_oauth_authorize,
            // Hugging Face account (model downloads as the signed-in user)
            hf_account::hf_account_status,
            hf_account::hf_sign_in,
            hf_account::hf_sign_in_cancel,
            hf_account::hf_sign_out,
            // Logging & diagnostics
            log_frontend,
            get_log_path,
            clear_logs,
            get_log_size,
            collect_diagnostics,
            // State persistence
            store_read,
            store_read_batch,
            store_write,
            store_delete,
            // Health check
            ping,
            health_check,
            // Voice transcription
            recording_preflight,
            start_recording,
            pause_recording,
            resume_recording,
            stop_recording,
            discard_recording,
            finalize_recording_bundle,
            recover_orphan_recordings,
            get_recording_state,
            transcribe_file,
            cancel_transcription,
            import_media,
            list_whisper_models,
            download_whisper_model,
            cancel_model_download,
            delete_whisper_model,
            // Speaker identification
            speaker_models_status,
            download_speaker_models,
            cancel_speaker_models_download,
            delete_speaker_models,
            analyze_speakers,
            embed_speaker_turns,
            voice_profiles_list,
            voice_profile_save,
            voice_profile_rename,
            voice_profiles_merge,
            voice_profile_delete,
            voice_profiles_delete_all,
            voice_profiles_match,
            enrol_own_voice,
            extract_audio_clip,
            // Local AI inference
            get_system_memory,
            list_local_models,
            download_local_model,
            cancel_local_model_download,
            delete_local_model,
            add_custom_local_model,
            remove_custom_local_model,
            search_huggingface_models,
            fetch_hf_model_details,
            start_local_server,
            stop_local_server,
            get_local_server_status,
            get_local_server_log,
            start_completion_server,
            stop_completion_server,
            get_completion_server_status,
            check_llama_server_available,
            // Model metadata
            get_model_metadata,
            get_runtime_model_metadata,
            // Hardware-aware model recommendation
            model_fit::hardware::detect_hardware_profile,
            model_fit::estimate_model_fit,
            model_fit::read_gguf_capabilities,
            get_local_server_rss,
            // Actions dashboard
            scan_actions,
            // Network sandboxing proxy
            network_domain_respond,
            network_proxy_status,
            // Secure credential storage
            store_credential,
            get_credential,
            delete_credential,
            migrate_credentials,
            // Web search
            web_search,
            // Link preview metadata
            fetch_link_metadata,
            // System font enumeration
            list_system_fonts,
            // System accent color bridge (macOS NSColor.controlAccentColor)
            get_system_accent_color,
            // System tray
            tray::update_tray_badge,
            tray::update_tray_recent,
            tray::set_tray_visible,
            tray::set_close_to_tray,
            tray::show_main_window_command,
            html_preview_register,
            html_preview_unregister,
        ]);

    builder
        .setup(|app| {
            // Log startup at Info before restricting to Warn — this line always appears.
            log::info!(target: "notesage::lifecycle", "Notesage starting up (version {})", app.package_info().version);
            // Default to Warn until user raises it in Settings via set_log_level().
            log::set_max_level(log::LevelFilter::Warn);

            // Kill orphaned agent processes from previous sessions that weren't cleaned up
            // (e.g. app was force-quit or crashed). PID-file based with identity
            // verification — the old system-wide `pkill -f claude-agent-acp` also
            // killed matching processes owned by OTHER apps (a terminal Claude Code
            // session, another editor's ACP agent).
            acp::kill_orphaned_acp_agents();
            // Kill orphaned llama-server by PID file — NOT pkill, which would kill
            // llama-server instances from other apps (Ollama, LM Studio, etc.) and
            // race with the frontend's auto-start after app updates.
            local_inference::kill_orphaned_servers();
            sandbox::cleanup_legacy_profiles();
            log::debug!(target: "notesage::lifecycle", "Cleaned up orphaned agent processes");

            // Partial model downloads are kept so they can be continued;
            // remove the ones no model on offer can continue.
            //
            // On its own thread, not here: it lists the models directory and
            // reads the model catalogue, and nothing at launch waits for the
            // answer. Run inline it was a cost on every launch that no
            // startup profile had ever measured; this way there is none to
            // measure, and the line below still says what it took.
            let models_dir = app.state::<LocalInferenceState>().models_dir().to_path_buf();
            let sweep = std::thread::Builder::new()
                .name("partial-download-sweep".into())
                .spawn(move || {
                    let started = std::time::Instant::now();
                    let removed = model_management::remove_unresumable_partial_files(&models_dir);
                    for name in &removed {
                        log::info!(target: "notesage::local_ai", "Removed stale partial download: {}", name);
                    }
                    log::info!(
                        target: "notesage::local_ai",
                        "[perf:startup] partial-download sweep: removed={} ms={:.1}",
                        removed.len(),
                        started.elapsed().as_secs_f64() * 1000.0
                    );
                });
            if let Err(e) = sweep {
                // Housekeeping only: stale partial files wait for the next launch.
                log::warn!(target: "notesage::local_ai", "Could not start the partial-download sweep: {}", e);
            }

            // Tell the frontend when the Hugging Face account changes (a
            // sign-in, or a token found rejected in the middle of a download).
            hf_account::attach(app.handle());

            // Set up system tray
            #[cfg(desktop)]
            if let Err(e) = tray::setup_tray(app) {
                log::error!(target: "notesage::tray", "Failed to set up tray: {}", e);
            }

            // Start the automations scheduler tick loop (gated on the master
            // enable flag; emits `automation-due` for the frontend runner).
            automations::spawn_scheduler(app.handle().clone());

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app_handle, event| {
            match event {
                RunEvent::Exit => {
                    log::info!(target: "notesage::lifecycle", "App exiting — stopping child processes");
                    // FIRST, write the open document's unsaved text: it is one
                    // small write, and the recording stop below may take
                    // seconds the system does not always grant. Auto-save runs a
                    // second after the last keystroke, and ⌘Q gives the WebView
                    // no turn to save, so the text typed inside that second is
                    // only held here (see `commands::unsaved`).
                    if let Some((path, result)) =
                        app_handle.state::<UnsavedDocumentState>().flush_for_exit()
                    {
                        match result {
                            Ok(()) => log::info!(target: "notesage::lifecycle", "Saved unsaved edits on exit: {path}"),
                            Err(e) => log::error!(target: "notesage::lifecycle", "Could not save unsaved edits on exit: {e}"),
                        }
                    }
                    // Then stop a live recording, so its WAV is valid on disk
                    // before anything else can hold the exit up. Bounded: a
                    // stuck audio driver cannot block the quit. The bundle is
                    // recovered from staging on the next launch.
                    #[cfg(desktop)]
                    app_handle
                        .state::<RecordingState>()
                        .stop_for_exit(commands::recording::EXIT_STOP_TIMEOUT);
                    // Speaker sample clips are voice data: none outlive the app.
                    #[cfg(desktop)]
                    commands::speakers::clip::purge_all(&commands::speakers::clip::default_clip_dir());
                    // Stop all ACP agent subprocesses
                    app_handle.state::<AcpState>().stop_all_sync();
                    // Stop all network proxies (after ACP agents so connections close first)
                    app_handle.state::<NetworkProxyState>().stop_all_sync();
                    // Stop all MCP server subprocesses
                    app_handle.state::<McpState>().stop_all_sync();
                    // Stop local inference server
                    app_handle.state::<LocalInferenceState>().stop_sync();
                    // Stop sandbox violation monitor
                    app_handle.state::<SandboxMonitorState>().stop_sync();
                }
                RunEvent::WindowEvent { label, event: tauri::WindowEvent::CloseRequested { api, .. }, .. } => {
                    if label == "main" && tray::is_close_to_tray(app_handle) {
                        // Hide window instead of closing when close-to-tray is enabled
                        api.prevent_close();
                        if let Some(window) = app_handle.get_webview_window("main") {
                            let _ = window.hide();
                        }
                        log::debug!(target: "notesage::tray", "Window hidden to tray");
                    }
                }
                #[cfg(target_os = "macos")]
                RunEvent::Opened { urls } => {
                    // Handle file associations — macOS sends file:// URLs when opening .md files
                    let paths: Vec<String> = urls
                        .iter()
                        .filter_map(|url| {
                            if url.scheme() == "file" {
                                url.to_file_path().ok().map(|p| p.to_string_lossy().into_owned())
                            } else {
                                None
                            }
                        })
                        .collect();
                    if !paths.is_empty() {
                        log::info!(target: "notesage::lifecycle", "File association open: {:?}", paths);
                        if let Some(window) = app_handle.get_webview_window("main") {
                            let _ = window.emit("open-files", paths);
                        }
                    }
                }
                _ => {}
            }
        });
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Regression for the v0.46.0-alpha.17/18 startup crash: a plugin that calls
    /// `tokio::spawn` from its `setup` hook panics with "there is no reactor
    /// running, must be called from the context of a Tokio 1.x runtime" unless a
    /// runtime is ENTERED on the main thread before the Tauri builder runs. This
    /// proves `build_app_runtime()` + `enter()` is the mechanism that prevents it.
    ///
    /// The plugin that originally tripped this is gone, but the property it
    /// exposed is not: any future plugin spawning from `setup` depends on it.
    /// The app collects nothing and phones nowhere on its own behalf.
    ///
    /// Successor to `telemetry_crates_are_gated_off_the_ios_target`, which only
    /// kept the SDKs out of the iOS binary so the App Store label could say
    /// "Data Not Collected". Both streams are gone from every target now, and
    /// the privacy policy at notesage.io/privacy states that plainly — so the
    /// claim has to hold for desktop too, not just the phone.
    ///
    /// Asserted against the manifest because that is the guarantee the compiler
    /// then enforces everywhere: with the crates absent, any reintroduced
    /// `sentry::` or `tauri_plugin_aptabase::` reference fails the build rather
    /// than quietly shipping. Reinstating either means updating the published
    /// policy first — this test is where that decision surfaces.
    #[test]
    fn no_telemetry_sdk_is_linked_on_any_target() {
        let manifest = include_str!("../Cargo.toml");
        for krate in ["sentry", "aptabase"] {
            assert!(
                !manifest.to_lowercase().contains(krate),
                "{krate} reappeared in Cargo.toml — the published privacy policy \
                 says the app collects nothing, so adding it back is a policy \
                 change, not just a dependency change"
            );
        }
    }

    #[test]
    fn entered_app_runtime_provides_a_reactor_for_plugin_setup() {
        // Failure precondition: with no runtime entered on this thread, there is
        // no reactor — exactly the state that made the `tokio::spawn` panic.
        assert!(
            tokio::runtime::Handle::try_current().is_err(),
            "test thread must start with no entered runtime",
        );

        let rt = build_app_runtime();
        {
            let _guard = rt.enter();
            // A reactor is now available on this thread …
            assert!(
                tokio::runtime::Handle::try_current().is_ok(),
                "entering the app runtime must provide a reactor",
            );
            // … so a spawn from a plugin's `setup` hook no longer panics.
            // `spawn` returning a handle (rather than unwinding) is the
            // assertion; the task itself is a no-op.
            let _join = tokio::spawn(async {});
        }
    }
}
