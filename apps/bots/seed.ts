// this script inserts two bot accounts directely into the postgres schema 

import {prisma} from "db";
import { MM_USER_ID , TAKER_USER_ID } from "./config";


async function seedBots(){

    console.log("Seeding the bot accounts into postgress..");

    const bots = [
        {id : MM_USER_ID , username : "bot_market_maker" , balances : "10000000"},
        {id : TAKER_USER_ID , username : "bot_retail_taker", balances : "500000"},
    ];

    for(const bot of bots){

        const existing = await prisma.user.findUnique({
            where : {id: bot.id},
        });

        if(!existing){

            const dummyPassword = await Bun.password.hash("BotPassword123!");

            await prisma.user.create({
                data: {
                    id : bot.id,
                    username:bot.username,
                    password: dummyPassword,
                    wallet:{
                        create:{
                            amountAvail : bot.balances,
                            amountLocked : "0",
                        },
                    },
                },
            });
            console.log(`[Seed] , verified ${bot.username} wallet balence`)
        }
    }

    console.log("Bot accounts ready  ! ");
    process.exit(0);
}

seedBots().catch((err)=> {
    console.error("Failed to seed bots :" , err);
    // this is basicaly exit with an status code of success 
    process.exit(0);
});