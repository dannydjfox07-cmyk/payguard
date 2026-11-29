// SPDX-License-Identifier: MIT
pragma solidity ^0.8.28;

import {Script} from "forge-std/Script.sol";
import {console2} from "forge-std/console2.sol";
import {PayGuard} from "../contracts/PayGuard.sol";

contract Deploy is Script {
    uint256 constant QDAY_TESTNET_CHAIN_ID = 44005;

    function run() external {
        // Ensure we are deploying to the intended network.
        require(
            block.chainid == QDAY_TESTNET_CHAIN_ID,
            "Wrong network: expected QDay Aevum"
        );

        // Load deployment configuration.
        uint256 deployerPrivateKey = vm.envUint("DEPLOYER_PRIVATE_KEY");
        address tokenAddress = vm.envAddress("TUSD8_ADDRESS");

        require(tokenAddress != address(0), "Invalid token address");
        require(tokenAddress.code.length > 0, "Token contract not found");

        // Deploy PayGuard.
        vm.startBroadcast(deployerPrivateKey);

        PayGuard payGuard = new PayGuard(tokenAddress);

        vm.stopBroadcast();

        console2.log("PayGuard deployed at:", address(payGuard));
        console2.log("Owner:", payGuard.owner());
        console2.log("Payment token:", address(payGuard.paymentToken()));
    }
}
