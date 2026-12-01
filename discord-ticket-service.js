class DiscordTicketServiceError extends Error {
  constructor(message, status) {
    super(message);
    this.name = 'DiscordTicketServiceError';
    this.status = status;
  }
}

class DiscordTicketService {
  constructor({ botToken, guildId, categoryId, staffRoleId, ownerId, announcementChannelId, apiBase }) {
    this.apiBase = String(apiBase || 'https://discord.com/api/v10').replace(/\/+$/, '');
    this.botToken = botToken;
    this.guildId = guildId;
    this.categoryId = categoryId || null;
    this.staffRoleId = staffRoleId || null;
    this.ownerId = ownerId || null;
    this.announcementChannelId = announcementChannelId || null;
    this.botUserId = null;
  }

  isConfigured() {
    return Boolean(this.botToken && this.guildId);
  }

  async request(path, options = {}) {
    const response = await fetch(`${this.apiBase}${path}`, {
      ...options,
      signal: AbortSignal.timeout(10_000),
      headers: {
        Authorization: `Bot ${this.botToken}`,
        // Discord answers 400 "invalid JSON" when this header is sent without a body (unban, add role).
        ...(options.body === undefined ? {} : { 'Content-Type': 'application/json' }),
        ...(options.headers || {}),
      },
    });
    if (!response.ok) {
      const detail = await response.json().catch(() => null);
      const error = new DiscordTicketServiceError('Discord rejected the ticket request.', response.status);
      error.discordCode = typeof detail?.code === 'number' ? detail.code : undefined;
      throw error;
    }
    return response.status === 204 ? null : response.json();
  }

  async currentBotUserId() {
    if (this.botUserId) return this.botUserId;
    const botUser = await this.request('/users/@me');
    if (!botUser?.id) throw new DiscordTicketServiceError('Discord did not return the bot identity.', 502);
    this.botUserId = botUser.id;
    return this.botUserId;
  }

  async createMatchTicket({ matchCode, matchUrl, requester, participants = [] }) {
    if (!this.isConfigured()) throw new DiscordTicketServiceError('Discord ticketing is not configured.', 503);
    const botUserId = await this.currentBotUserId();
    const ticketPermissions = String(1024 + 2048 + 16384 + 32768 + 65536); // view, send, embed, attach, read history
    const participantIds = [...new Set([requester.discord_id, ...participants.map((participant) => participant.discord_id), this.ownerId]
      .filter((id) => /^\d{17,20}$/.test(String(id || ''))))];
    const permissionOverwrites = [
      { id: this.guildId, type: 0, deny: '1024' }, // hide every ticket from @everyone
      { id: botUserId, type: 1, allow: ticketPermissions },
      ...participantIds.map((id) => ({ id, type: 1, allow: ticketPermissions })),
      ...(this.staffRoleId && /^\d{17,20}$/.test(this.staffRoleId) ? [{ id: this.staffRoleId, type: 0, allow: ticketPermissions }] : []),
    ];
    const channel = await this.request(`/guilds/${this.guildId}/channels`, {
      method: 'POST',
      headers: { 'X-Audit-Log-Reason': encodeURIComponent('DonutWagers match support request') },
      body: JSON.stringify({
        name: `match-${matchCode}`.slice(0, 100),
        type: 0,
        ...(this.categoryId ? { parent_id: this.categoryId } : {}),
        topic: `DonutWagers support ticket for ${matchUrl}`.slice(0, 1024),
        permission_overwrites: permissionOverwrites,
      }),
    });
    const minecraftName = requester.minecraft_username || 'Minecraft not verified';
    await this.request(`/channels/${channel.id}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        content: `**DonutWagers match support**\nMatch: <${matchUrl}>\nRequested by: ${String(requester.discord_username).replace(/[`*_~|>\\]/g, '')} (${minecraftName})`,
        allowed_mentions: { parse: [] },
      }),
    });
    return {
      channelId: channel.id,
      channelUrl: `https://discord.com/channels/${this.guildId}/${channel.id}`,
    };
  }

  async postAnnouncement({ title, message }) {
    if (!this.botToken || !this.announcementChannelId) throw new DiscordTicketServiceError('Discord announcements are not configured.', 503);
    if (!/^\d{17,20}$/.test(String(this.announcementChannelId))) throw new DiscordTicketServiceError('The Discord announcement channel ID is invalid.', 500);
    const created = await this.request(`/channels/${this.announcementChannelId}/messages`, {
      method: 'POST',
      body: JSON.stringify({
        embeds: [{
          title: String(title || 'DonutWagers announcement').slice(0, 256),
          description: String(message || '').slice(0, 4096),
          color: 16760591,
          footer: { text: 'DonutWagers Official' },
          timestamp: new Date().toISOString(),
        }],
        allowed_mentions: { parse: [] },
      }),
    });
    return { messageId: created.id, channelId: this.announcementChannelId, messageUrl: `https://discord.com/channels/${this.guildId}/${this.announcementChannelId}/${created.id}` };
  }

  async banGuildMember(discordId, reason) {
    if (!this.isConfigured()) throw new DiscordTicketServiceError('Discord moderation is not configured.', 503);
    if (!/^\d{17,20}$/.test(String(discordId || ''))) throw new DiscordTicketServiceError('Invalid Discord user ID.', 400);
    await this.request(`/guilds/${this.guildId}/bans/${encodeURIComponent(discordId)}`, {
      method: 'PUT',
      headers: { 'X-Audit-Log-Reason': encodeURIComponent(`DonutWagers ban: ${String(reason || 'No reason').slice(0, 350)}`) },
      body: JSON.stringify({ delete_message_seconds: 0 }),
    });
  }

  /**
   * Puts a player into the server with the access token from their login (needs the guilds.join scope).
   * Discord answers 201 when it added them and 204 when they were already in; both mean they are in now.
   * The bot must be in the server with the Create Invite permission.
   */
  async addGuildMember(discordId, accessToken) {
    if (!this.isConfigured()) throw new DiscordTicketServiceError('Discord server joining is not configured.', 503);
    if (!/^\d{15,22}$/.test(String(discordId || '')) || !accessToken) throw new DiscordTicketServiceError('Invalid Discord user or token.', 400);
    await this.request(`/guilds/${this.guildId}/members/${encodeURIComponent(discordId)}`, {
      method: 'PUT',
      headers: { 'X-Audit-Log-Reason': 'Joined through DonutWagers login' },
      body: JSON.stringify({ access_token: accessToken }),
    });
    return 'joined';
  }

  /** Gives a server member a role. Discord answers 204, and giving a role they already have changes nothing. */
  async addMemberRole(discordId, roleId, reason) {
    if (!this.isConfigured()) throw new DiscordTicketServiceError('Discord roles are not configured.', 503);
    if (!/^\d{17,20}$/.test(String(discordId || '')) || !/^\d{17,20}$/.test(String(roleId || ''))) throw new DiscordTicketServiceError('Invalid Discord user or role ID.', 400);
    await this.request(`/guilds/${this.guildId}/members/${encodeURIComponent(discordId)}/roles/${encodeURIComponent(roleId)}`, {
      method: 'PUT',
      headers: { 'X-Audit-Log-Reason': encodeURIComponent(String(reason || 'DonutWagers').slice(0, 350)) },
    });
  }

  async unbanGuildMember(discordId, reason = 'DonutWagers ban revoked') {
    if (!this.isConfigured()) throw new DiscordTicketServiceError('Discord moderation is not configured.', 503);
    if (!/^\d{17,20}$/.test(String(discordId || ''))) throw new DiscordTicketServiceError('Invalid Discord user ID.', 400);
    try {
      await this.request(`/guilds/${this.guildId}/bans/${encodeURIComponent(discordId)}`, {
        method: 'DELETE',
        headers: { 'X-Audit-Log-Reason': encodeURIComponent(String(reason).slice(0, 350)) },
      });
    } catch (error) {
      // 404 "Unknown Ban": they are not banned on Discord (unbanned by hand, or banned before sync). Nothing to undo.
      if (error instanceof DiscordTicketServiceError && error.status === 404) return 'not_banned';
      throw error;
    }
    return 'unbanned';
  }
}

module.exports = { DiscordTicketService, DiscordTicketServiceError };
