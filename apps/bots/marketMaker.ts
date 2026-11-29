// this is the file that has an 5 level ladder that automatically 
// refils collateral and all in the inventory 

import { ExchangeClient } from "./client";
import { MM_CONFIG } from "./config";

export class MarketMakerBot {

    private lastQuotePrice : number = 0 ;
    private isProcessing : boolean = false;
    private activeOrders : Array<{id:string ; side : "BID" | "ASK"}> = [];


    constructor(
        // the client here is an axios instance 
    private client : ExchangeClient,
    public marketId: string,
    public symbol : string,
    public baseToken : string,
    private baseQty : number = 0.05
    ){}

//this is the main orchratoer that handles the execution for the teo functions define below 
async onMarkPriceUpdate(markPrice : number){

        if(this.isProcessing || markPrice <=0) return ; 

        const drift = Math.abs(markPrice - this.lastQuotePrice)/(this.lastQuotePrice || 1);
        if(this.lastQuotePrice > 0 && drift < MM_CONFIG.requoteDriftThreshold){
            return ;
        }

        this.isProcessing = true;

        try{
            // this is basically an collater check collateral 
            await this.selfHeal();

            await this.refreshQuotes(markPrice);
            this.lastQuotePrice = markPrice;   
        }catch(err : any){
         console.log(`[MM ${this.symbol}] Error updating quotes:` , err?.response?.data || err?.message || err); 
        }finally{
            this.isProcessing = false;
        }
}
 
//check if the current bot has enough money to support the order 
private async selfHeal(){
    const live = await this.client.getLiveState();
    if(!live) return ; 

    const avail = parseFloat(live.balances?.available_bal || "0");

    if(avail < MM_CONFIG.minAvailableBalances){
        console.log(`[MM Health] Collateral low ($${avail.toFixed(2)}).Auto-refilling $${MM_CONFIG.refillAmount}...`);
        await this.client.onRamp(MM_CONFIG.refillAmount).catch(()=> {});

        const positions = live.postions || live.positions || [] ;

        const myPos = positions.find((p :any) => p.marketId === this.marketId);
        if(myPos){
            const size = Math.abs(parseFloat(myPos.qty || "0"));
            if(size > MM_CONFIG.maxInventoryQty){
                console.log(`[MM Inventory] Skew too large (${size} ${this.baseToken}).Flattenting position...`);
                await this.client.exitPosition(this.marketId, size.toString()).catch(()=> {});

            }
        }
    }
}

//job of this function is to cancel previos quotes 
private async refreshQuotes(centerPrice : number){

        for(const order of this.activeOrders){

            await this.client.cancelOrder(order.id,this.marketId, order.side).catch(()=> {});

        }
        this.activeOrders = []; 
 
        // at this point all the orders are concelled 
        const newActiveOrders : Array<{ id : string ; side : "BID" | "ASK"}> = [];

        // this loop will run 5 times as this is the depth we have defined the levels for 
        // as we will place 5 bids and 5 asks through out the time for this loop 
        for( let i =1 ; i<= MM_CONFIG.levels ; i++){

           // the offset is the distance form the fair price 
            const offset = (MM_CONFIG.baseSpreadPercent/2)+(i-1)*MM_CONFIG.levelSpacing;
            const bidPrice = (centerPrice *(1-offset)).toFixed(2);
            const askPrice = (centerPrice * (1 + offset)).toFixed(2);
            const qty = (this.baseQty * Math.pow(1.3, i - 1)).toFixed(3); // Larger size deeper in book
        

            // placing an bid here 
        const bidRes = await this.client.placeOrder({
            marketId : this.marketId,
            side : "BID",
            orderType : "LIMIT",
            price: bidPrice,
            qty ,
        }) .catch(() => null);

        if(bidRes?.data?.orderId){

            newActiveOrders.push({id:bidRes.data.orderId , side : "BID"});

        }
         
        //placing an ask over here 
       const askRes = await this.client.placeOrder({
        marketId: this.marketId,
        side: "ASK",
        orderType: "LIMIT",
        price: askPrice,
        qty,
      }).catch(() => null);

      

         if (askRes?.data?.orderId) {
        newActiveOrders.push({ id: askRes.data.orderId, side: "ASK" });
      }
    }

    this.activeOrders = newActiveOrders;
}}
