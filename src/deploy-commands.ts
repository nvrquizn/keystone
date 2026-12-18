import { REST, Routes } from "discord.js";
import { commandRegistrationData } from "./commands/index.js";
import { config } from "./config.js";

const rest = new REST({ version: "10" }).setToken(config.DISCORD_TOKEN);
const body = commandRegistrationData();
await rest.put(Routes.applicationGuildCommands(config.CLIENT_ID, config.GUILD_ID), { body });
console.log(`Deployed ${body.length} guild command(s).`);
