--- @sync entry

-- driveget: fast TestingLogs downloads via `rclone copy` against the Drive
-- remote (not the slow FUSE mount).
--
--   plugin driveget -- sel                  download selected/hovered mount entries
--   plugin driveget -- pick                 fzf picker over the remote listing
--   plugin driveget -- log                  view the latest transfer log
--   plugin driveget -- refresh              flush the rclone mount's dir cache, re-read cwd
--   plugin driveget -- reload               (used by the script after the flush)
--   plugin driveget -- 'notify <lvl> "<msg>"'   (used by the background worker)

local SCRIPT = "$HOME/.config/yazi/plugins/driveget.yazi/driveget.sh"

local function notify(content, level)
	ya.notify { title = "Drive", content = content, level = level or "info", timeout = 5 }
end

return {
	entry = function(_, job)
		local args = job and job.args or {}
		local mode = args[1] or "sel"

		if mode == "notify" then
			return notify(args[3] or "", args[2])
		end

		local tab = cx.active
		local cwd = tostring(tab.current.cwd)

		if mode == "pick" then
			return ya.emit("shell", { block = true, SCRIPT .. " pick " .. ya.quote(cwd) })
		elseif mode == "log" then
			return ya.emit("shell", { block = true, SCRIPT .. " log" })
		elseif mode == "refresh" then
			return ya.emit("shell", { orphan = true, SCRIPT .. " refresh " .. ya.quote(cwd) })
		elseif mode == "reload" then
			-- FUSE mounts send no change events, so bounce through the parent to
			-- force yazi to re-read the folder, keeping the cursor where it was.
			local h = tab.current.hovered
			local parent = tab.current.cwd.parent
			if parent then
				ya.emit("cd", { parent })
			end
			return ya.emit("reveal", { h and h.url or tab.current.cwd })
		end

		local paths = {}
		for _, u in pairs(tab.selected) do
			paths[#paths + 1] = ya.quote(tostring(u))
		end
		if #paths == 0 and tab.current.hovered then
			paths[1] = ya.quote(tostring(tab.current.hovered.url))
		end
		if #paths == 0 then
			return notify("Nothing selected", "warn")
		end
		ya.emit("shell", { block = true, SCRIPT .. " sel " .. table.concat(paths, " ") })
	end,
}
