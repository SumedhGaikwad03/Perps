// this taker file is used to take liqudity away from the exchage 
// this exchage clent is an http rest api that talk to the client 
import { ExchangeClient } from "./client";
import { TAKER_CONFIG } from "./config";

export class TakerBot {

    private timer : NodeJS.Timeout | null = null ; 

    constructor (
        private client : ExchangeClient,
        public marketId : string ,
        public symbol : string 
    ){}

    start(){
        // using this keyword for instance isolation 
     this.timer = setInterval(async () => {

        try {
            // this is pruely random in terms of qty and side 
            const side : "BID" | "ASK" = Math.random()> 0.5 ? "BID":"ASK";
 
            const randomQty = ( TAKER_CONFIG.minQty + Math.random() * (TAKER_CONFIG.maxQty - TAKER_CONFIG.minQty)).toFixed(3);
             
            await this.client.placeOrder({
                marketId : this.marketId,
                side,
                orderType : "MARKET",
                qty : randomQty,
                leverage : "5",
            });

            console.log(`[Taker Flow] executed ${side} for ${randomQty} ${this.symbol}`);
        }catch(err : any ){

            // just skip it 
        }

     }, TAKER_CONFIG.intervalMs);

    }

    stop(){
        if(this.timer) clearInterval(this.timer);
    }
}